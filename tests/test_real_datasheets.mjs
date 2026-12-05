import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as pdfjs from "../node_modules/pdfjs-dist/legacy/build/pdf.mjs";
import { reconstructPageLines, buildHardwareIndex, searchDatasheetPages } from "../extension/lib/parser.js";
import {
  encodeBitfields,
  decodeRegisterHex,
  exportCHeader,
  exportCMSIS_SVD,
  exportKiCadPinCSV,
  exportKiCadSymbol,
  exportPinoutMarkdown,
  exportRegistersMarkdown,
  exportLLMContext,
} from "../extension/lib/exporter.js";

async function parsePdfFile(pdfPath) {
  const raw = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjs.getDocument({ data: raw, verbosity: 0 }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    pages.push({ page: p, rows: reconstructPageLines(tc.items) });
  }
  return buildHardwareIndex(pages, { fileName: path.basename(pdfPath) });
}

// 1. Texas Instruments INA226 (I2C power monitor, 16-bit regs, NO official SVD!)
console.log("=== [1/4] Texas Instruments INA226 (I2C sensor, 16-bit) ===");
const ti = await parsePdfFile("samples/ti_ina226.pdf");
console.log("TI INA226 meta:", ti.meta);
assert.ok(ti.meta.registerCount >= 5, `Expected >=5 TI regs, got ${ti.meta.registerCount}`);
assert.ok(ti.meta.bitfieldRegisterCount >= 1, `Expected >=1 TI bitfield reg, got ${ti.meta.bitfieldRegisterCount}`);
assert.ok(ti.meta.pinCount >= 8, `Expected >=8 TI pins, got ${ti.meta.pinCount}`);
const tiCfg = ti.registers.find((r) => r.offset === "0x00" && r.fields.length >= 3);
assert.ok(tiCfg, "Expected INA226 Configuration Register (0x00) with bitfields");
console.log("TI Config reg:", tiCfg.name, tiCfg.offset, `${tiCfg.bitWidth}-bit`, "fields:", tiCfg.fields.map((f) => `${f.name}[${f.bits}]`));

// Verify bidirectional bitfield calculator on real TI INA226 0x4127 reset value!
const tiDecoded = decodeRegisterHex(tiCfg, "0x4127");
console.log("Decoded 0x4127 on INA226 Config:", tiDecoded);
assert.equal(tiDecoded.MODE, 7, "INA226 0x4127 MODE[2:0] must decode to 7 (continuous shunt+bus)");
assert.equal(tiDecoded.RST, 0, "INA226 0x4127 RST[15] must decode to 0");
const tiEncoded = encodeBitfields(tiCfg, { AVG: 4, MODE: 7 });
console.log("Encoded AVG=4, MODE=7:", tiEncoded.hex, "|", tiEncoded.cExpr);
assert.equal(tiEncoded.hex, "0x0807", "AVG=4 (bits 11:9 -> 0x0800) | MODE=7 (bits 2:0 -> 0x0007) must be 0x0807");

const tiCsv = exportKiCadPinCSV(ti);
assert.ok(tiCsv.includes("KiCad_Electrical_Type") && tiCsv.includes("SDA") && tiCsv.includes("SCL"), "TI KiCad CSV invalid");
console.log("TI KiCad CSV preview:\n" + tiCsv.split("\n").slice(0, 6).join("\n"));

// Validate KiCad 7/8 .kicad_sym S-expression balance & 2.54mm grid
const tiSym = exportKiCadSymbol(ti);
assert.ok(tiSym.startsWith("(kicad_symbol_lib (version 20231120)"), "Invalid KiCad sym header");
assert.ok(tiSym.includes('(pin bidirectional line') && tiSym.includes('(name "SDA"'), "Missing SDA pin in KiCad sym");
let depth = 0;
for (const ch of tiSym) {
  if (ch === "(") depth++;
  else if (ch === ")") depth--;
  assert.ok(depth >= 0, "Negative paren depth in .kicad_sym");
}
assert.equal(depth, 0, "Unbalanced parentheses in .kicad_sym");
fs.writeFileSync("samples/ti_ina226_generated.kicad_sym", tiSym, "utf8");

// Validate CMSIS-SVD XML structure on TI INA226 (no official SVD!)
const tiSvd = exportCMSIS_SVD(ti);
assert.ok(tiSvd.includes("<device ") && tiSvd.includes("<name>CONFIGURATION</name>") && tiSvd.includes("<addressOffset>0x00</addressOffset>") && tiSvd.includes("<bitOffset>9</bitOffset>"), "TI CMSIS-SVD missing expected register/bitfield tags");
fs.writeFileSync("samples/ti_ina226_generated.svd", tiSvd, "utf8");

// 2. Bosch Sensortec BME280 (I2C/SPI env sensor, 8-bit regs, NO official SVD!)
console.log("\n=== [2/4] Bosch Sensortec BME280 (I2C/SPI sensor, 8-bit) ===");
const bosch = await parsePdfFile("samples/bosch_bme280.pdf");
console.log("Bosch BME280 meta:", bosch.meta);
assert.ok(bosch.meta.registerCount >= 8, `Expected >=8 Bosch regs, got ${bosch.meta.registerCount}`);
assert.ok(bosch.meta.bitfieldRegisterCount >= 3, `Expected >=3 Bosch bitfield regs, got ${bosch.meta.bitfieldRegisterCount}`);
const ctrlMeas = bosch.registers.find((r) => r.name === "CTRL_MEAS");
assert.ok(ctrlMeas && ctrlMeas.offset === "0xf4" && ctrlMeas.fields.length >= 3, "Expected Bosch ctrl_meas (0xF4) with osrs_t/osrs_p/mode");
assert.equal(ctrlMeas.bitWidth, 8, "BME280 ctrl_meas must be detected as 8-bit");
console.log("Bosch ctrl_meas:", ctrlMeas.offset, `${ctrlMeas.bitWidth}-bit`, "fields:", ctrlMeas.fields.map((f) => `${f.name}[${f.bits}]`));

const bEnc = encodeBitfields(ctrlMeas, { OSRS_T: 2, OSRS_P: 5, MODE: 3 });
console.log("Bosch ctrl_meas encoded:", bEnc.hex, "|", bEnc.bin, "|", bEnc.cExpr);
assert.equal(bEnc.hex, "0x57", "osrs_t=2 (010<<5=0x40) | osrs_p=5 (101<<2=0x14) | mode=3 (11=0x03) = 0x57");
const bDec = decodeRegisterHex(ctrlMeas, "0x57");
assert.deepEqual(bDec, { OSRS_T: 2, OSRS_P: 5, MODE: 3 }, "Round-trip decode of 0x57 failed");

// 3. Espressif ESP32-C3 (78 pages)
console.log("\n=== [3/4] Espressif ESP32-C3 (78 pages) ===");
const esp = await parsePdfFile("samples/esp32-c3_datasheet_en.pdf");
console.log("ESP32-C3 meta:", esp.meta);
assert.ok(esp.meta.pinCount >= 40, `Expected >=40 ESP32-C3 pins, got ${esp.meta.pinCount}`);
assert.ok(esp.meta.specCount >= 10, `Expected >=10 ESP32-C3 specs, got ${esp.meta.specCount}`);
const espCsv = exportKiCadPinCSV(esp);
assert.ok(espCsv.includes("SPICS0") && espCsv.includes("power_in"), "ESP32 KiCad CSV check failed");

// 4. Raspberry Pi RP2040 (615 pages)
console.log("\n=== [4/4] Raspberry Pi RP2040 (615 pages) ===");
const rp = await parsePdfFile("samples/rp2040-datasheet.pdf");
console.log("RP2040 meta:", rp.meta);
assert.ok(rp.meta.registerCount >= 1000, `Expected >=1000 RP2040 regs, got ${rp.meta.registerCount}`);
assert.ok(rp.meta.bitfieldRegisterCount >= 400, `Expected >=400 RP2040 bitfield regs, got ${rp.meta.bitfieldRegisterCount}`);
const header = exportCHeader(rp, rp.registers.slice(0, 10));
assert.ok(header.includes("#define SL_FIELD_PREP") && header.includes("(v)"), "C header builder macros missing");
const hits = searchDatasheetPages(rp, "PROC1_INTE3");
assert.ok(hits.length >= 1, "Search failed on RP2040");
const ctx = exportLLMContext(rp, "PROC1_INTE3", hits);
assert.ok(ctx.includes("0x13c"), "Context missing 0x13c");

console.log("\nALL 4-VENDOR REAL DATASHEET & BITFIELD CALCULATOR TESTS PASSED!");
