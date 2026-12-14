import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as pdfjs from "../node_modules/pdfjs-dist/legacy/build/pdf.mjs";
import { reconstructPageLines, buildHardwareIndex, searchDatasheetPages } from "../extension/lib/parser.js";
import {
  encodeBitfields,
  decodeRegisterHex,
  diffRegisterHex,
  exportCHeader,
  exportRustModule,
  exportCMSIS_SVD,
  exportKiCadPinCSV,
  exportKiCadSymbol,
  exportRegistersMarkdown,
  exportPinoutMarkdown,
  exportLLMContext,
} from "../extension/lib/exporter.js";

async function parsePdfFile(pdfPath, fileName = path.basename(pdfPath)) {
  const raw = new Uint8Array(fs.readFileSync(pdfPath));
  const task = pdfjs.getDocument({ data: raw, verbosity: 0, isEvalSupported: false });
  const pages = [];
  try {
    const doc = await task.promise;
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const tc = await page.getTextContent();
      pages.push({ page: pageNo, rows: reconstructPageLines(tc.items) });
    }
  } finally {
    await task.destroy();
  }
  return buildHardwareIndex(pages, { fileName });
}

function assertPinout(index, names) {
  assert.deepEqual(index.pins.map(p => [p.pinNo, p.name]), names.map((name, i) => [i + 1, name]), index.meta.title);
}

// 1. Texas Instruments INA226 (I2C power monitor, 16-bit regs, NO official SVD!)
console.log("=== [1/12] Texas Instruments INA226 (I2C sensor, 16-bit) ===");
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
const roundTrip = encodeBitfields(tiCfg, tiDecoded, "0x4127");
assert.equal(roundTrip.hex, "0x4127");
assert.match(roundTrip.cExpr, /0x4000u/);
assert.equal(encodeBitfields(tiCfg, { ...tiDecoded, MODE: 0 }, "0x4127").hex, "0x4120");
for (const width of [31, 32]) {
  const word = { name: "WORD", bitWidth: 32, fields: [{ name: "DATA", width, lsb: 32 - width }] };
  const decoded = decodeRegisterHex(word, "0xFFFFFFFF");
  assert.equal(decoded.DATA, 2 ** width - 1);
  assert.equal(encodeBitfields(word, decoded, "0xFFFFFFFF").hex, "0xFFFFFFFF");
  assert.equal(encodeBitfields(word, { DATA: 0 }, "0xFFFFFFFF").value, BigInt(32 - width));
}
console.log("S06: INA226", roundTrip.hex, "31/32-bit maxima: 2147483647 / 4294967295");
for (const writer of [exportCHeader, exportRustModule, exportCMSIS_SVD, exportKiCadSymbol, exportKiCadPinCSV, exportRegistersMarkdown, exportPinoutMarkdown]) {
  assert.throws(() => writer(ti, []), /0 matching items to export/);
}
const manyPins = Array.from({ length: 160 }, (_, pos) => ({ name: `PIN${pos}`, pinNo: pos + 1 }));
assert.throws(() => encodeBitfields(tiCfg, { MODE: "invalid" }), SyntaxError);
assert.equal(exportKiCadSymbol(ti, manyPins).match(/\(pin /g).length, 160);
console.log("S07: 7 empty selections rejected, 160/160 pins");
const tiEncoded = encodeBitfields(tiCfg, { AVG: 4, MODE: 7 });
console.log("Encoded AVG=4, MODE=7:", tiEncoded.hex, "|", tiEncoded.cExpr);
assert.equal(tiEncoded.hex, "0x0807", "AVG=4 (bits 11:9 -> 0x0800) | MODE=7 (bits 2:0 -> 0x0007) must be 0x0807");

const tiCsv = exportKiCadPinCSV(ti);
assert.ok(tiCsv.includes("KiCad_Electrical_Type") && tiCsv.includes("SDA") && tiCsv.includes("SCL"), "TI KiCad CSV invalid");
console.log("TI KiCad CSV preview:\n" + tiCsv.split("\n").slice(0, 6).join("\n"));

// Keep the INA226-specific checks in addition to the structural checks below.
const tiSym = exportKiCadSymbol(ti);
assert.ok(tiSym.includes('(pin bidirectional line') && tiSym.includes('(name "SDA"'), "Missing SDA pin in KiCad sym");

// Validate CMSIS-SVD XML structure on TI INA226 (no official SVD!)
const tiSvd = exportCMSIS_SVD(ti);
assert.ok(tiSvd.includes("<device ") && tiSvd.includes("<name>CONFIGURATION</name>") && tiSvd.includes("<addressOffset>0x00</addressOffset>") && tiSvd.includes("<bitOffset>9</bitOffset>"), "TI CMSIS-SVD missing expected register/bitfield tags");

// Validate Register Hex Diff on TI INA226 (0x4127 -> 0x4927 flips AVG from 0 to 4)
const tiDiff = diffRegisterHex(tiCfg, "0x4127", "0x4927");
assert.ok(tiDiff && tiDiff.changedCount === 1, `Expected 1 changed field on INA226 diff, got ${tiDiff?.changedCount}`);
assert.equal(tiDiff.changed[0].name, "AVG");
assert.equal(tiDiff.changed[0].before, 0);
assert.equal(tiDiff.changed[0].after, 4);

// Validate Rust #![no_std] module export on TI INA226
const tiRust = exportRustModule(ti);
assert.ok(tiRust.includes("#![no_std]"), "Rust export missing #![no_std]");
assert.ok(tiRust.includes("pub struct Configuration(pub u16);"), "Rust export missing Configuration u16 struct");
assert.ok(tiRust.includes("pub const OFFSET: u32 = 0x00;"), "Rust export missing OFFSET 0x00");
assert.ok(tiRust.includes("pub const fn avg(self) -> u16") && tiRust.includes("pub const fn with_avg(self, val: u16) -> Self"), "Rust export missing typed avg getter/builder");
let rustBraceDepth = 0;
for (const ch of tiRust) {
  if (ch === "{") rustBraceDepth++;
  else if (ch === "}") rustBraceDepth--;
  assert.ok(rustBraceDepth >= 0, "Negative brace depth in Rust export");
}
assert.equal(rustBraceDepth, 0, "Unbalanced braces in Rust export");

// 2. Bosch Sensortec BME280 (I2C/SPI env sensor, 8-bit regs, NO official SVD!)
console.log("\n=== [2/12] Bosch Sensortec BME280 (I2C/SPI sensor, 8-bit) ===");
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
const bDiff = diffRegisterHex(ctrlMeas, "0x57", "0x74");
assert.equal(bDiff.changedCount, 2, "Bosch 0x57 -> 0x74 must detect 2 changed fields (OSRS_T & MODE)");
const boschRust = exportRustModule(bosch);
assert.ok(boschRust.includes("pub struct CtrlMeas(pub u8);") && boschRust.includes("pub const OFFSET: u32 = 0xf4;"), "Bosch 8-bit Rust struct invalid");

// 3. Espressif ESP32-C3 (78 pages)
console.log("\n=== [3/12] Espressif ESP32-C3 (78 pages) ===");
const esp = await parsePdfFile("samples/esp32-c3_datasheet_en.pdf");
console.log("ESP32-C3 meta:", esp.meta);
assert.ok(esp.meta.pinCount >= 40, `Expected >=40 ESP32-C3 pins, got ${esp.meta.pinCount}`);
assert.ok(esp.meta.specCount >= 10, `Expected >=10 ESP32-C3 specs, got ${esp.meta.specCount}`);
const espCsv = exportKiCadPinCSV(esp);
assert.ok(espCsv.includes("SPICS0") && espCsv.includes("power_in"), "ESP32 KiCad CSV check failed");

// 4. Raspberry Pi RP2040 (615 pages)
console.log("\n=== [4/12] Raspberry Pi RP2040 (615 pages) ===");
const rp = await parsePdfFile("samples/rp2040-datasheet.pdf");
console.log("RP2040 meta:", rp.meta);
assert.ok(rp.meta.parseMs < 150, `RP2040 indexing took ${rp.meta.parseMs} ms`);
assert.ok(rp.meta.registerCount >= 1000, `Expected >=1000 RP2040 regs, got ${rp.meta.registerCount}`);
assert.ok(rp.meta.bitfieldRegisterCount >= 400, `Expected >=400 RP2040 bitfield regs, got ${rp.meta.bitfieldRegisterCount}`);
const header = exportCHeader(rp);
const rpOffsets = rp.registers.filter(reg => /^0x[0-9a-f]{1,8}$/i.test(reg.offset)).map(reg => reg.offset);
assert.equal(rpOffsets.length, 946);
const rpRust = exportRustModule(rp);
const rpSvd = exportCMSIS_SVD(rp);
const offsetSummary = `Verified offsets: ${rpOffsets.length} / ${rp.registers.length} (omitted ${rp.registers.length - rpOffsets.length} registers with unknown offset)`;
for (const output of [header, rpRust, rpSvd]) assert.ok(output.includes(offsetSummary));
assert.deepEqual([...header.matchAll(/^#define \w+_OFFSET\s+\((0x\w+)u\)/gm)].map(match => match[1]), rpOffsets);
assert.deepEqual([...rpRust.matchAll(/pub const OFFSET: u32 = (0x\w+);/g)].map(match => match[1]), rpOffsets);
assert.deepEqual([...rpSvd.matchAll(/<addressOffset>([^<]+)<\/addressOffset>/g)].map(match => match[1]).sort(), rpOffsets.toSorted());
assert.doesNotMatch(rpSvd, /<baseAddress>/);
assert.match(rpSvd, /unknown baseAddress/i);
assert.throws(() => exportCMSIS_SVD(rp, [{ ...rp.registers[0], offset: null }]), /Verified offsets: 0 \/ 1/);
assert.equal(exportRegistersMarkdown(rp).split("\n").filter(line => line.includes(" | p.")).length, rp.registers.length);
console.log("S02 RP2040:", offsetSummary, "C/Rust/SVD exact; false zeros: 0");
assert.ok(header.includes("#define SL_FIELD_PREP") && header.includes("(v)"), "C header builder macros missing");
const hits = searchDatasheetPages(rp, "PROC1_INTE3");
assert.ok(hits.length >= 1, "Search failed on RP2040");
const ctx = exportLLMContext(rp, "PROC1_INTE3", hits);
assert.ok(ctx.includes("0x13c"), "Context missing 0x13c");

// 5. Texas Instruments ADS1115 (57p, 16-bit I2C ADC)
console.log("\n=== [5/12] Texas Instruments ADS1115 (16-bit I2C ADC) ===");
const ads = await parsePdfFile("samples/ti_ads1115.pdf");
console.log("TI ADS1115 meta:", ads.meta);
assertPinout(ads, ["ADDR", "ALERT/RDY", "GND", "AIN0", "AIN1", "AIN2", "AIN3", "VDD", "SDA", "SCL"]);
assert.ok(ads.specs.some(s => s.page === 5 && s.parameter === "Long-term Offset drift" && s.value === "±1 | LSB"));
const adsVariant = await parsePdfFile("samples/ti_ads1115.pdf", "ti_ads1114-datasheet.pdf");
assertPinout(adsVariant, ["ADDR", "ALERT/RDY", "GND", "AIN0", "AIN1", "NC", "NC", "VDD", "SDA", "SCL"]);
const adsCfg = ads.registers.find((r) => r.name === "CONFIG" && r.offset === "0x01");
assert.ok(adsCfg && adsCfg.bitWidth === 16 && adsCfg.fields.length === 9, `Expected ADS1115 CONFIG 16-bit with 9 fields, got ${adsCfg?.fields?.length}`);
const adsDec = decodeRegisterHex(adsCfg, "0x8583");
assert.equal(adsDec.OS, 1, "ADS1115 0x8583 OS[15] must be 1");
assert.equal(adsDec.PGA, 2, "ADS1115 0x8583 PGA[11:9] must be 2 (+/-2.048V)");
assert.equal(adsDec.DR, 4, "ADS1115 0x8583 DR[7:5] must be 4 (128 SPS)");
assert.equal(adsDec.COMP_QUE, 3, "ADS1115 0x8583 COMP_QUE[1:0] must be 3");

// 6. Texas Instruments INA219 (38p, 16-bit I2C Current Monitor)
console.log("\n=== [6/12] Texas Instruments INA219 (16-bit I2C Current Monitor) ===");
const ina219 = await parsePdfFile("samples/ti_ina219.pdf");
console.log("TI INA219 meta:", ina219.meta);
assertPinout(ina219, ["IN+", "IN-", "GND", "VS", "SCL", "SDA", "A0", "A1"]);
assert.equal(ina219.pins[1].type, "Analog Input");
assert.ok(ina219.specs.some(s => s.page === 5 && s.parameter === "ADC basic resolution" && s.value === "12 | 12 | bits"));
const ina219Cfg = ina219.registers.find((r) => r.name === "CONFIGURATION" && r.offset === "0x00");
assert.ok(ina219Cfg && ina219Cfg.bitWidth === 16 && ina219Cfg.fields.length === 6, `Expected INA219 CONFIGURATION 16-bit with 6 fields, got ${ina219Cfg?.fields?.length}`);
const ina219Dec = decodeRegisterHex(ina219Cfg, "0x399F");
assert.equal(ina219Dec.BRNG, 1, "INA219 0x399F BRNG[13] must be 1 (32V)");
assert.equal(ina219Dec.PG, 3, "INA219 0x399F PG[12:11] must be 3 (/8)");
assert.equal(ina219Dec.MODE, 7, "INA219 0x399F MODE[2:0] must be 7");

// 7. Analog Devices ADXL345 (36p, 8-bit 3-axis accelerometer)
console.log("\n=== [7/12] Analog Devices ADXL345 (8-bit MEMS Accelerometer) ===");
const adxl = await parsePdfFile("samples/adi_adxl345.pdf");
console.log("ADI ADXL345 meta:", adxl.meta);
assertPinout(adxl, ["VDD I/O", "GND", "RESERVED", "GND", "GND", "VS", "CS", "INT1", "INT2", "NC", "RESERVED", "SDO/ALT ADDRESS", "SDA/SDI/SDIO", "SCL/SCLK"]);
assert.ok(adxl.specs.some(s => s.page === 4 && s.parameter === "Turn-On and Wake-Up Time" && s.value === "ODR = 3200 Hz | 1.4 | ms"));
assert.ok(adxl.meta.registerCount >= 25, `Expected >=25 ADXL345 regs, got ${adxl.meta.registerCount}`);
const adxlFmt = adxl.registers.find((r) => r.name === "DATA_FORMAT" && r.offset === "0x31");
assert.ok(adxlFmt && adxlFmt.bitWidth === 8 && adxlFmt.fields.length >= 5, "Expected ADXL345 DATA_FORMAT (0x31) bitfields");
const adxlDec = decodeRegisterHex(adxlFmt, "0x0B");
assert.equal(adxlDec.FULL_RES, 1, "ADXL345 DATA_FORMAT 0x0B FULL_RES[3] must be 1");
assert.equal(adxlDec.RANGE, 3, "ADXL345 DATA_FORMAT 0x0B RANGE[1:0] must be 3 (+/-16g)");

// 8. Microchip MCP23017 (42p, 8-bit 16-GPIO I2C Expander)
console.log("\n=== [8/12] Microchip MCP23017 (16-Bit I2C I/O Expander) ===");
const mcp = await parsePdfFile("samples/microchip_mcp23017.pdf");
console.log("Microchip MCP23017 meta:", mcp.meta);
assert.ok(mcp.meta.registerCount >= 20 && mcp.meta.bitfieldRegisterCount >= 20, "Expected >=20 MCP23017 bitfield regs");
assert.ok(mcp.meta.pinCount >= 24, `Expected >=24 MCP23017 pins, got ${mcp.meta.pinCount}`);
const iocon = mcp.registers.find((r) => r.name === "IOCON");
assert.ok(iocon && iocon.fields.some((f) => f.name === "BANK" && f.lsb === 7) && iocon.fields.some((f) => f.name === "SEQOP" && f.lsb === 5), "MCP23017 IOCON bitfields invalid");

// 9. NXP PCA9685 (52p, 16-Channel 12-Bit PWM LED/Servo Controller)
console.log("\n=== [9/12] NXP PCA9685 (16-Channel I2C PWM Controller) ===");
const pca = await parsePdfFile("samples/nxp_pca9685.pdf");
console.log("NXP PCA9685 meta:", pca.meta);
assert.ok(pca.meta.registerCount >= 70, `Expected >=70 PCA9685 regs, got ${pca.meta.registerCount}`);
assert.ok(pca.meta.pinCount >= 24, `Expected >=24 PCA9685 pins, got ${pca.meta.pinCount}`);
const mode1 = pca.registers.find((r) => r.name === "MODE1" && r.offset === "0x00");
assert.ok(mode1 && mode1.fields.length === 8, `Expected exact 8 fields in PCA9685 MODE1, got ${mode1?.fields?.length}: ${mode1?.fields?.map((f) => f.name)}`);
const mode1Dec = decodeRegisterHex(mode1, "0x21");
assert.equal(mode1Dec.AI, 1, "PCA9685 MODE1 0x21 AI[5] must be 1");
assert.equal(mode1Dec.ALLCALL, 1, "PCA9685 MODE1 0x21 ALLCALL[0] must be 1");

// 10. TDK / InvenSense MPU-6050 (47p, 6-axis IMU)
console.log("\n=== [10/12] TDK/InvenSense MPU-6050 (6-Axis I2C IMU) ===");
const mpu = await parsePdfFile("samples/invensense_mpu6050.pdf");
console.log("InvenSense MPU-6050 meta:", mpu.meta);
assert.deepEqual(mpu.pins.map(p => [p.pinNo, p.name]), [[null, "AD0"], [null, "FSYNC"], [null, "INT"], [null, "VDD"], [null, "VLOGIC"]]);
assert.ok(mpu.specs.some(s => s.page === 30 && s.value.includes("16384 LSB/g")));
assert.ok(mpu.specs.some(s => s.page === 32 && s.value.includes("250 °/s")));
assert.ok(mpu.specs.some(s => s.page === 41 && s.value.includes("32.768kHz")));
assert.ok(mpu.meta.registerCount >= 60 && mpu.meta.bitfieldRegisterCount >= 50, "Expected >=60 MPU-6050 regs");
const pwr1 = mpu.registers.find((r) => r.name === "PWR_MGMT_1" && r.offset === "0x6b");
assert.ok(pwr1 && pwr1.fields.some((f) => f.name === "CLKSEL" && f.lsb === 0), "MPU-6050 PWR_MGMT_1 bitfields missing");
const mpuDec = decodeRegisterHex(pwr1, "0x01");
assert.equal(mpuDec.CLKSEL, 1, "MPU-6050 PWR_MGMT_1 0x01 CLKSEL must be 1");

// 11. Nordic Semiconductor nRF24L01+ (78p, 2.4 GHz SPI RF Transceiver)
console.log("\n=== [11/12] Nordic Semiconductor nRF24L01+ (2.4 GHz RF Transceiver) ===");
const nrf = await parsePdfFile("samples/nordic_nrf24l01p.pdf");
console.log("Nordic nRF24L01+ meta:", nrf.meta);
assert.ok(nrf.meta.registerCount >= 10 && nrf.meta.bitfieldRegisterCount >= 10, `Expected >=10 nRF24L01+ regs, got ${nrf.meta.registerCount}`);
const nrfCfg = nrf.registers.find((r) => r.name === "CONFIG" && r.offset === "0x00");
assert.ok(nrfCfg && nrfCfg.fields.some((f) => f.name === "PWR_UP" && f.lsb === 1), "nRF24L01+ CONFIG bitfields missing");
const nrfDec = decodeRegisterHex(nrfCfg, "0x0E");
assert.equal(nrfDec.PWR_UP, 1, "nRF24L01+ CONFIG 0x0E PWR_UP[1] must be 1");
assert.equal(nrfDec.EN_CRC, 1, "nRF24L01+ CONFIG 0x0E EN_CRC[3] must be 1");

// 12. Maxim Integrated DS3231 (20p, I2C TCXO RTC)
console.log("\n=== [12/12] Maxim Integrated DS3231 (Precision I2C RTC) ===");
const ds = await parsePdfFile("samples/maxim_ds3231.pdf");
console.log("Maxim DS3231 meta:", ds.meta);
assertPinout(ds, ["32kHz", "VCC", "INT/SQW", "RST", ...Array(8).fill("N.C."), "GND", "VBAT", "SDA", "SCL"]);
assert.match(ds.pins[2].functions, /^Active-Low Interrupt or Square-Wave Output\./);
assert.ok(ds.specs.some(s => s.page === 4 && s.parameter === "Reset Active Time" && s.value === "tRST | 250 | ms"));
const dsCtrl = ds.registers.find((r) => r.name === "CONTROL" && r.offset === "0x0e");
assert.ok(dsCtrl && dsCtrl.fields.length === 8, `Expected DS3231 CONTROL 0x0e with 8 fields, got ${dsCtrl?.fields?.length}`);
const dsDec = decodeRegisterHex(dsCtrl, "0x1C");
assert.equal(dsDec.RS2, 1, "DS3231 CONTROL 0x1C RS2[4] must be 1");
assert.equal(dsDec.INTCN, 1, "DS3231 CONTROL 0x1C INTCN[2] must be 1");

const ercTypes = new Set("power_in power_out input output bidirectional passive no_connect tri_state open_collector open_emitter unspecified".split(" "));
function assertKiCadSymbol(text, expectedNumbers) {
  const token = /\s*(\(|\)|"(?:[^"\\\r\n]|\\["\\])*"|[^\s()"]+)/gy;
  const stack = [[]];
  const input = text.trim();
  while (token.lastIndex < input.length) {
    const match = token.exec(input);
    assert.ok(match, "Invalid token in .kicad_sym");
    const [, value] = match;
    if (value === "(") {
      const list = [];
      stack.at(-1).push(list);
      stack.push(list);
    } else if (value === ")") {
      assert.ok(stack.length > 1, "Unexpected closing parenthesis in .kicad_sym");
      stack.pop();
    } else {
      stack.at(-1).push(value.startsWith('"') ? JSON.parse(value) : value);
    }
  }
  assert.equal(stack.length, 1, "Unclosed .kicad_sym form");
  assert.equal(stack[0].length, 1, "Expected a single .kicad_sym root");
  const [root] = stack[0];
  assert.equal(root[0], "kicad_symbol_lib");
  assert.deepEqual(root[1], ["version", "20220914"]);
  const forms = (node, kind) => node.filter(v => Array.isArray(v) && v[0] === kind);
  const topSymbols = forms(root, "symbol");
  assert.equal(topSymbols.length, 1);
  const pins = forms(topSymbols[0], "symbol").flatMap(unit => forms(unit, "pin"));
  const numbers = new Map();
  for (const [pin, type, shape, ...properties] of pins) {
    assert.equal(pin, "pin");
    assert.ok(ercTypes.has(type), `Invalid KiCad ERC type ${type}`);
    assert.equal(shape, "line");
    const [[, x, y, angle]] = forms(properties, "at");
    for (const mm of [x, y]) {
      assert.match(mm, /^-?\d+(?:\.\d{1,2})?$/);
      assert.ok(Math.round(Number(mm) * 100) % 254 === 0, `Off-grid pin coordinate ${mm}`);
    }
    assert.match(angle, /^(?:0|90|180|270)$/);
    const [[, number]] = forms(properties, "number");
    const [[, name]] = forms(properties, "name");
    assert.ok(number && name);
    assert.equal(numbers.has(number), false, `Repeated KiCad pin number ${number}`);
    numbers.set(number, { name, type });
  }
  assert.deepEqual([...numbers.keys()].sort(), [...expectedNumbers].sort());
  return numbers;
}

// Strictly parse the XML subset emitted by the SVD writer, including its attributes and entities.
function readSvd(xml) {
  const declaration = '<?xml version="1.0" encoding="utf-8"?>';
  assert.ok(xml.startsWith(declaration));
  const stack = [{ name: "", children: [] }];
  const input = xml.slice(declaration.length);
  const token = /<[^<>]*>|[^<]+/gy;
  const checkXmlText = value => {
    assert.doesNotMatch(value, /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/u);
    assert.doesNotMatch(value, /&(?!amp;|lt;|gt;|quot;|apos;)|\]\]>/);
  };
  while (token.lastIndex < input.length) {
    const match = token.exec(input);
    assert.ok(match, "Invalid XML token");
    const [value] = match;
    if (value.startsWith("<!--")) {
      assert.match(value, /^<!-- (?:[^-]|-(?!-))* -->$/);
    } else if (value.startsWith("</")) {
      assert.ok(stack.length > 1, "Unexpected XML close tag");
      assert.equal(value, `</${stack.pop().name}>`);
    } else if (value.startsWith("<")) {
      const tag = /^<([A-Za-z_][\w.-]*)((?: [A-Za-z_][\w.:-]*="[^"]*")*)>$/.exec(value);
      assert.ok(tag, `Invalid XML start tag ${value}`);
      const [, name, attributes] = tag;
      const seen = new Set();
      for (const [, key, content] of attributes.matchAll(/ ([\w.:-]+)="([^"]*)"/g)) {
        assert.equal(seen.has(key), false, `Duplicate XML attribute ${key}`);
        seen.add(key);
        checkXmlText(content);
      }
      const node = { name, children: [], text: "" };
      stack.at(-1).children.push(node);
      stack.push(node);
    } else {
      checkXmlText(value);
      if (stack.length === 1) assert.match(value, /^\s*$/);
      else stack.at(-1).text += value;
    }
  }
  assert.equal(stack.length, 1, "Unclosed XML element");
  assert.equal(stack[0].children.length, 1, "Expected a single XML root");
  const [device] = stack[0].children;
  assert.equal(device.name, "device");
  return device;
}

const children = (node, tag) => node.children.filter(child => child.name === tag);
function child(node, tag) {
  const found = children(node, tag);
  assert.equal(found.length, 1, `Expected one <${tag}> in <${node.name}>`);
  return found[0];
}

function assertSvd(text) {
  const device = readSvd(text);
  const width = /^(?:8|16|32|64)$/;
  assert.match(child(device, "size").text, width);
  const registers = children(child(device, "peripherals"), "peripheral").flatMap(p => children(child(p, "registers"), "register"));
  const mappings = new Map();
  for (const reg of registers) {
    assert.match(child(reg, "addressOffset").text, /^0x[0-9a-f]{1,16}$/i);
    const size = child(reg, "size").text;
    assert.match(size, width);
    const fields = children(reg, "fields").flatMap(group => children(group, "field"));
    for (const field of fields) {
      const offset = child(field, "bitOffset").text;
      const bits = child(field, "bitWidth").text;
      assert.match(offset, /^(?:0|[1-9]\d*)$/);
      assert.match(bits, /^[1-9]\d*$/);
      assert.ok(Number(offset) + Number(bits) <= Number(size), `Field exceeds register size in ${child(reg, "name").text}`);
      for (const group of children(field, "enumeratedValues")) {
        const values = children(group, "enumeratedValue");
        assert.ok(values.length > 0);
        const map = new Map();
        for (const entry of values) {
          const value = child(entry, "value").text;
          assert.match(value, /^\d+$/);
          assert.ok(BigInt(value) < 1n << BigInt(bits));
          assert.equal(map.has(value), false);
          map.set(value, child(entry, "description").text);
        }
        mappings.set(`${child(reg, "name").text}.${child(field, "name").text}`, map);
      }
    }
  }
  return mappings;
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
function assertCHeader(header) {
  const guard = /^#ifndef (\S+)$/m.exec(header)?.[1];
  assert.match(guard, /^[A-Z][A-Z0-9_]*_REGS_H$/);
  assert.ok(header.includes(`#ifndef ${guard}\n#define ${guard}\n`));
  assert.ok(header.endsWith(`#endif /* ${guard} */`));
  const macros = header.split("\n").filter(line => line.startsWith("#define ")).map(line => line.slice(8).split(/[(\s]/)[0]);
  assert.ok(macros.length >= 3);
  for (const macro of macros) assert.match(macro, identifier);
  assert.equal(new Set(macros).size, macros.length, "Duplicate C macros");
}

function assertRustModule(source) {
  assert.match(source, /^#!\[no_std\]$/m);
  const names = [...source.matchAll(/^\s*pub (?:mod|struct|const fn) (\S+?)(?=[( ])/gm)].map(match => match[1]);
  for (const name of names) {
    assert.match(name, identifier);
    assert.doesNotMatch(name, /^(?:Self|self|try|gen|abstract)$/);
  }
  for (const impl of source.split(/^    impl /m).slice(1)) {
    const methods = [...impl.matchAll(/pub const fn (\w+)\(/g)].map(match => match[1]);
    assert.equal(new Set(methods).size, methods.length, "Duplicate Rust methods");
  }
}

const indices = [ti, bosch, esp, rp, ads, ina219, adxl, mcp, pca, mpu, nrf, ds];
// [Pin count, spec count, register count, bitfield register count] for the 12 original PDFs.
const expectedMetrics = [
  [10, 42, 10, 4], [8, 20, 13, 4], [46, 16, 0, 0], [48, 17, 1399, 476],
  [10, 43, 4, 3], [8, 53, 6, 2], [14, 16, 30, 8], [28, 10, 21, 21],
  [27, 4, 75, 2], [5, 11, 78, 74], [10, 23, 14, 12], [16, 25, 13, 5],
];
for (const [i, { meta }] of indices.entries()) {
  assert.deepEqual([meta.pinCount, meta.specCount, meta.registerCount, meta.bitfieldRegisterCount], expectedMetrics[i], meta.fileName);
}
for (const index of indices) {
  const numbers = new Set(index.pins.filter(p => p.pinNo !== null).map(p => String(p.pinNo)));
  assertKiCadSymbol(exportKiCadSymbol(index), numbers);
  const valid = index.registers.filter(reg => /^0x[0-9a-f]{1,8}$/i.test(reg.offset));
  if (valid.length) {
    const xml = exportCMSIS_SVD(index);
    assertSvd(xml);
    assert.equal(xml.match(/<register>/g).length, valid.length);
  } else {
    assert.throws(() => exportCMSIS_SVD(index), /Verified offsets: 0/);
  }
  assertCHeader(exportCHeader(index));
  assertRustModule(exportRustModule(index));
}
assert.equal(assertSvd(tiSvd).get("MASK_ENABLE.APOL")?.get("1"), "Inverted (active-high open collector)");
assert.equal(assertSvd(exportCMSIS_SVD(ina219)).get("CONFIGURATION.BRNG")?.get("0"), "16V FSR");

const edgeField = { name: "a-b", bits: "0", width: 1, lsb: 0, maskHex: "0x1", description: '0 = Off & <idle>; 1 = On > "run"' };
const edgeReg = { name: "9 MODE!", offset: "0x00", bitWidth: 8, page: 1, description: 'A & B < C > D "quoted"\u0001 💡', fields: [edgeField, { ...edgeField, name: "a b" }, { ...edgeField, name: "with_a_b" }] };
const edge = {
  meta: { title: "9 <chip> & \"demo\" */" },
  pins: [{ pinNo: 1, name: 'A)"\\', type: "power_out" }, { pinNo: 1, name: "Alias" }, { pinNo: 2, name: "VDD", type: "power_out" }, { pinNo: "EP", name: "N.C." }, { pinNo: null, name: "Unnumbered" }],
  registers: [edgeReg, { ...edgeReg, name: "Self", fields: [{ ...edgeField, name: "try" }, { ...edgeField, name: "gen" }] }, { ...edgeReg, name: "!?" }],
};
const escapedSvd = exportCMSIS_SVD(edge);
const mixed = [null, undefined, "?", "42h", "0x00"].map((offset, pos) => ({ ...edgeReg, name: "REG" + pos, offset }));
for (const writer of [exportCHeader, exportRustModule, exportCMSIS_SVD]) {
  const output = writer(edge, mixed);
  assert.match(output, /Verified offsets: 1 \/ 5 \(omitted 4 registers with unknown offset\)/);
  assert.doesNotMatch(output, /REG[0-3]/i);
  assert.match(output, /REG4/i);
}
assert.doesNotMatch(escapedSvd, /<(?:baseAddress|resetValue)>/);
assert.doesNotMatch(exportRustModule(edge), /pub const RESET:/);
assert.match(exportCMSIS_SVD(edge, [{ ...edgeReg, baseAddress: "0x40001000" }]), /<baseAddress>0x40001000<\/baseAddress>/);
assert.match(escapedSvd, /A &amp; B &lt; C &gt; D &quot;quoted&quot; 💡/);
const edgeValues = [...assertSvd(escapedSvd).values()];
assert.deepEqual([...edgeValues[0]], [["0", "Off &amp; &lt;idle&gt;"], ["1", "On &gt; &quot;run&quot;"]]);
assertCHeader(exportCHeader(edge));
assertRustModule(exportRustModule(edge));
const edgePins = assertKiCadSymbol(exportKiCadSymbol(edge), ["1", "2", "EP"]);
assert.deepEqual(edgePins.get("1"), { name: 'A)"\\', type: "power_out" });
assert.equal(edgePins.get("2").type, "power_out");
assert.equal(edgePins.get("EP").type, "no_connect");
const extended = { ...edgeReg, bitWidth: 8, fields: [{ ...edgeField, lsb: 12, width: 4 }] };
assert.match(exportCMSIS_SVD(edge, [extended]), /<size>16<\/size>/);
assert.throws(() => exportCMSIS_SVD(edge, [{ ...extended, offset: "42h" }]), /Invalid .*address offset/);
assert.throws(() => exportCMSIS_SVD(edge, [{ ...extended, fields: [{ ...edgeField, width: 0 }] }]), /Invalid bit range/);

const { parseBusTrace, disassembleBusTrace, formatDisassemblyMarkdown } = await import("../extension/lib/bus_disassembler.js");
const trace = name => fs.readFileSync(`samples/traces/${name}`, "utf8");
const fieldsOf = tx => Object.fromEntries(tx.fields.map(({ name, value }) => [name, value]));
const inaTrace = trace("ina226_saleae_i2c.csv");
const inaReport = disassembleBusTrace(ti, inaTrace);
assert.deepEqual(inaReport.transactions.map(tx => [tx.direction, tx.regOffsetHex, tx.valueHex, tx.ack]), [
  ["W", "0x00", "0x4127", true], ["R", "0xFE", "0x5449", true], ["W", "0x01", "0x0000", true],
  ["W", "0x00", "0x6127", true], ["W", "0x00", "0x41", true], ["W", "0x00", "0x4127", false],
]);
assert.deepEqual(fieldsOf(inaReport.transactions[0]), { RST: 0, AVG: 0, VBUSCT: 4, VSHCT: 4, MODE: 7 });
assert.equal(inaReport.transactions[1].registerName, "MANUFACTURER_ID");
assert.deepEqual(inaReport.transactions[1].rawLine.split("\n").map(line => line.split(",")[1]),
  ["start", "address", "data", "start", "address", "data", "data", "stop"]);
assert.deepEqual(inaReport.anomalies.map(a => [a.txIndex, a.code, a.severity, a.page]), [
  [2, "WRITE_TO_READ_ONLY", "error", 24], [3, "RESERVED_BIT_NONZERO", "warning", 22],
  [4, "WIDTH_MISMATCH", "error", 22], [5, "NACK", "error", 22],
]);
assert.match(inaReport.anomalies[1].message, /0x2000/);
assert.match(formatDisassemblyMarkdown(inaReport), /CONFIGURATION \(0x00, p\.22\) <= 0x4127/);
assert.match(formatDisassemblyMarkdown(inaReport), /## Anomalies[\s\S]*WRITE_TO_READ_ONLY/);
assert.equal(disassembleBusTrace(ti, inaTrace, { deviceAddress: "0x41" }).transactions.length, 0);
console.log("INA226 trace anomalies:", inaReport.anomalies.map(a => `#${a.txIndex} ${a.code}`).join(", "));

const bmeReport = disassembleBusTrace(bosch, trace("bme280_spi_init.csv"));
assert.deepEqual(bmeReport.transactions.map(tx => [tx.direction, tx.regOffsetHex, tx.registerName, tx.valueHex]), [
  ["W", "0xF2", "CTRL_HUM", "0x01"], ["W", "0xF4", "CTRL_MEAS", "0x57"], ["R", "0xD0", "ID", "0x60"],
]);
assert.deepEqual(fieldsOf(bmeReport.transactions[1]), { OSRS_T: 2, OSRS_P: 5, MODE: 3 });
assert.deepEqual(bmeReport.anomalies, []);
assert.equal(disassembleBusTrace(bosch, "SPI W 0x74 0x57").transactions[0].registerName, "CTRL_MEAS");
const framedSpi = '"name","type","start_time","duration","mosi","miso"\n"A, SPI",enable,0,0,,\n"A, SPI",result,0.01,0.01,0x54,0xFF\n"A, SPI",result,0.02,0.01,0x00,0x60\n"A, SPI",disable,0.03,0,,';
assert.deepEqual(parseBusTrace(framedSpi, { spiReadMask: "0x40" }).map(tx => [tx.direction, tx.regOffsetHex, tx.dataBytes]), [["R", "0x14", [0x60]]]);

const mpuReport = disassembleBusTrace(mpu, trace("mpu6050_i2c_bringup.txt"));
assert.equal(mpuReport.transactions[0].registerName, "PWR_MGMT_1");
assert.equal(mpuReport.transactions[0].regOffsetHex, "0x6B");
assert.equal(mpuReport.transactions[0].valueHex, "0x01");
assert.equal(fieldsOf(mpuReport.transactions[0]).CLKSEL, 1);
assert.deepEqual(mpuReport.anomalies.map(a => [a.txIndex, a.code]), [[3, "UNKNOWN_REGISTER"]]);

const wide = { registers: [{ name: "WORD", offset: "0x20", bitWidth: 32, page: 4, reset: "0x00000000", access: "RW",
  description: "TOP: 1 = Ready; RSVD: 0 = Clear", fields: [
    { name: "TOP", bits: "31:30", msb: 31, lsb: 30, width: 2, description: "0 = Idle; 3 = Active" },
    { name: "RSVD", bits: "29", msb: 29, lsb: 29, width: 1, description: "" },
  ],
}] };
const littleEndian = disassembleBusTrace(wide, "[0.0012] W 0x40: 0x20 00 00 00 E0", { endian: "le" });
assert.equal(littleEndian.transactions[0].valueHex, "0xE0000000");
assert.deepEqual(littleEndian.transactions[0].fields[0], { name: "TOP", bits: "31:30", msb: 31, lsb: 30, value: 3, valueHex: "0x3", label: "Active" });
assert.equal(littleEndian.anomalies[0].code, "RESERVED_BIT_NONZERO");
const wideRead = disassembleBusTrace(wide, "R 0x40: 0x20 -> 40 00 00 00");
assert.equal(wideRead.transactions[0].fields[0].label, "Ready");
assert.equal(wideRead.transactions[0].fields[1].label, "Clear");
assert.equal(disassembleBusTrace(ti, "R 0x40: 0xFE -> 49 54", { endian: "le" }).transactions[0].valueHex, "0x5449");
assert.equal(parseBusTrace("SPI W 0x74 0x57")[0].regOffsetHex, "0x74");
assert.equal(parseBusTrace("W 0x40: 0x00 0x41 0x27 NACK")[0].ack, false);
assert.throws(() => parseBusTrace("W 0x40: 0x00 0xGG"), /line 1/i);

const { parseKicadSchematic, auditSchematicAgainstDatasheet, formatSchematicAuditMarkdown } = await import("../extension/lib/schematic_auditor.js");
const smokePath = "samples/schematics/bme280_smoke_board.kicad_sch";
const cleanPath = "samples/schematics/ina226_clean_board.kicad_sch";
const smokeText = fs.readFileSync(smokePath, "utf8");
const cleanText = fs.readFileSync(cleanPath, "utf8");
const smokeAudit = auditSchematicAgainstDatasheet(bosch, smokeText);
assert.equal(smokeAudit.summary.status, "FAIL");
assert.deepEqual(smokeAudit.findings.filter(f => f.code === "OVER_VOLTAGE_SUPPLY").map(f => [f.pin, f.net, f.datasheetPage]).sort(), [["6", "+5V", 8], ["8", "+5V", 8]]);
assert.deepEqual(smokeAudit.findings.filter(f => f.code === "MISSING_I2C_PULLUP").map(f => f.pin).sort(), ["3", "4"]);
assert.equal(smokeAudit.findings.filter(f => f.code === "MISSING_DECOUPLING_CAP").length, 1);
assert.match(formatSchematicAuditMarkdown(smokeAudit), /OVER_VOLTAGE_SUPPLY.*p\. 8/);
const cleanAudit = auditSchematicAgainstDatasheet(ti, cleanText);
assert.deepEqual([cleanAudit.summary.status, cleanAudit.summary.errors, cleanAudit.summary.warnings, cleanAudit.summary.checkedPins], ["PASS", 0, 0, 10]);
assert.deepEqual(cleanAudit.pinAudit.filter(p => ["A0", "A1", "VS"].includes(p.name)).map(p => [p.name, p.net, p.voltageV]), [["A1", "GND", 0], ["A0", "GND", 0], ["VS", "+3V3", 3.3]]);
console.log("BME280 schematic:", smokeAudit.summary.status, smokeAudit.findings.map(f => `${f.code} ${f.ref}.${f.pin} (${f.net}, p.${f.datasheetPage})`).join(", "));
console.log("INA226 schematic:", cleanAudit.summary.status, `${cleanAudit.summary.errors} errors, ${cleanAudit.summary.warnings} warnings, ${cleanAudit.summary.checkedPins} checked pins`);

const syntheticNetlist = `(export (version "E")
  (components (comp (ref U1) (value INA226) (libsource (lib Sensor) (part INA226))))
  (libparts (libpart (lib Sensor) (part INA226) (pins (pin (num 6) (name VS) (type power_in)))))
  (nets (net (code 1) (name /BUS) (node (ref U1) (pin 4) (pinfunction SDA) (pintype bidirectional))
      (node (ref U1) (pin 5) (pinfunction SCL) (pintype input)))
    (net (code 2) (name "unconnected-(U1-VS-Pad6)") (node (ref U1) (pin 6) (pintype power_in)))
    (net (code 3) (name "unconnected-(U1-GND-Pad7)") (node (ref U1) (pin 7) (pinfunction GND) (pintype power_in+no_connect)))))`;
const shortAudit = auditSchematicAgainstDatasheet(ti, syntheticNetlist, { ref: "u1" });
assert.deepEqual(shortAudit.findings.filter(f => f.code === "PIN_CONFLICT_OR_SHORT").map(f => [f.pin, f.net]), [["4", "/BUS"]]);
assert.deepEqual(shortAudit.findings.filter(f => f.code === "FLOATING_CRITICAL_PIN").map(f => f.pin), ["6"]);

const driverNetlist = `(export (components (comp (ref U1) (value TEST1234)) (comp (ref U2) (value DRIVER)))
  (nets (net (code 1) (name /+5V)
    (node (ref U1) (pin 1) (pinfunction GPIO1) (pintype output))
    (node (ref U2) (pin 3) (pinfunction OUT) (pintype output)))
    (net (code 2) (name "unconnected-(U1-SDI/SDA-Pad2)")
      (node (ref U1) (pin 2) (pinfunction "SDI/SDA") (pintype bidirectional+no_connect)))))`;
const driverAudit = auditSchematicAgainstDatasheet({
  meta: { title: "TEST1234" },
  pins: [{ pinNo: 1, name: "GPIO1", type: "Digital output", page: 2 }],
  specs: [{ parameter: "Digital I/O voltage", value: "Maximum | 3.6 V", page: 9 }],
}, driverNetlist);
assert.deepEqual(driverAudit.findings.map(f => [f.code, f.pin, f.datasheetPage]), [
  ["PIN_CONFLICT_OR_SHORT", "1", 2], ["OVER_VOLTAGE_SUPPLY", "1", 9],
]);
assert.deepEqual(driverAudit.pinAudit.map(p => [p.net, p.noConnect]), [["/+5V", false], [null, true]]);

const topology = `(kicad_sch (lib_symbols (symbol "Test:IC"
  (symbol "IC_1_1" (pin input line (at 2 3 0) (name "SIGNAL") (number "1")))))
  (symbol (lib_id "Test:IC") (at 10 10 90) (mirror x) (unit 1) (property "Reference" "U1"))
  (wire (pts (xy 4 12) (xy 10 12))) (wire (pts (xy 6 10) (xy 6 14)))
  (label "Main" (at 4 12 0)) (global_label "Crossing" (at 6 14 0))
  (hierarchical_label "Main" (at 1 1 0)) (label "3.3V" (at 1 1 0)))`;
const parsedTopology = parseKicadSchematic(topology);
assert.deepEqual(parsedTopology.components[0].pins[0], { number: "1", name: "SIGNAL", electricalType: "input", x: 7, y: 12, net: "Main" });
assert.deepEqual(parsedTopology.nets.map(n => [n.name, n.voltageV]).sort(), [["Crossing", null], ["Main", 3.3]]);
assert.equal(parseKicadSchematic(topology.replace(/\)$/, " (junction (at 6 12)))")).nets.length, 1);
const railShort = topology.replace(/\)$/, ' (label "GND" (at 1 1 0)))');
assert.equal(parseKicadSchematic(railShort).nets.find(net => net.name === "Main").voltageV, null);
const railShortAudit = auditSchematicAgainstDatasheet({ pins: [], specs: [] }, railShort, { ref: "U1" });
assert.deepEqual(railShortAudit.findings.map(f => [f.code, f.net]), [["PIN_CONFLICT_OR_SHORT", "Main"]]);
assert.throws(() => parseKicadSchematic("(kicad_sch"), /S-expression/);

function runCli(pdf, ...args) {
  const result = spawnSync(process.execPath, ["bin/siliconlens.mjs", pdf, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const cli = (...args) => runCli("samples/ti_ina219.pdf", ...args);
const cliTraceArgs = ["samples/ti_ina226.pdf", "--trace", "samples/traces/ina226_saleae_i2c.csv", "--bus", "i2c", "--addr", "0x40", "--endian", "be"];
assert.deepEqual(JSON.parse(runCli(...cliTraceArgs, "--format", "json")), inaReport);
assert.match(runCli(...cliTraceArgs), /## Timeline[\s\S]*MANUFACTURER\\_ID/);
assert.deepEqual(JSON.parse(runCli("samples/bosch_bme280.pdf", "--audit-sch", smokePath, "--ref", "U1", "--format", "json")), smokeAudit);
assert.match(runCli("samples/ti_ina226.pdf", "--audit-sch", cleanPath), /PASS[\s\S]*Pin-by-pin/);
const cliSummary = JSON.parse(cli("--format", "summary"));
assert.equal(cliSummary.meta.pinCount, 8);
assert.equal(cliSummary.samplePins[1].name, "IN-");
assert.equal(JSON.parse(cli("--decode", "CONFIGURATION=0x399F")).fields.BRNG, 1);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "siliconlens-cli-"));
try {
  const out = path.join(temp, "ina219.svd");
  assert.match(cli("--format", "svd", "--out", out), /^Wrote svd/);
  assert.equal(assertSvd(fs.readFileSync(out, "utf8")).get("CONFIGURATION.BRNG").get("0"), "16V FSR");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

for (const file of ["parser.js", "exporter.js", "bus_disassembler.js", "schematic_auditor.js"]) {
  assert.deepEqual(fs.readFileSync(`landing/engine/${file}`), fs.readFileSync(`extension/lib/${file}`));
}
for (const file of [smokePath, cleanPath]) {
  assert.deepEqual(fs.readFileSync(`landing/${file}`), fs.readFileSync(file));
}
for (const file of ["ina226_saleae_i2c.csv", "bme280_spi_init.csv", "mpu6050_i2c_bringup.txt"]) {
  assert.deepEqual(fs.readFileSync("samples/traces/" + file), fs.readFileSync("landing/samples/traces/" + file));
}

// Exercise both stdio framings in one session, including a multibyte request ID.
const pdfPath = "samples/ti_ina226.pdf";
const rpc = (method, params, id) => JSON.stringify({ jsonrpc: "2.0", method, params, id });
const toolCall = (name, args, id) => rpc("tools/call", { name, arguments: { pdfPath, ...args } }, id);
const exportRequest = toolCall("export_artifact", { format: "kicad" }, "KiCad µ");
const mcpProcess = spawnSync(process.execPath, ["bin/siliconlens-mcp.mjs"], {
  input: [
    rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke-test", version: "1" } }, 1),
    rpc("notifications/initialized"),
    rpc("tools/list", {}, 2),
    toolCall("decode_hex", { registerName: "CONFIGURATION", hexValue: "0x4127" }, 3),
    toolCall("diff_register_hex", { registerName: "CONFIGURATION", oldHex: "0x4127", newHex: "0x4927" }, 12),
    toolCall("parse_datasheet", {}, 4),
    toolCall("list_pins", {}, 5),
    toolCall("disassemble_bus_trace", { tracePath: "samples/traces/ina226_saleae_i2c.csv", bus: "i2c", deviceAddress: "0x40", endian: "be" }, 6),
    toolCall("disassemble_bus_trace", { traceText: "R 0x40: 0xFE -> 54 49" }, 7),
    toolCall("disassemble_bus_trace", { traceText: "W 0x40: 0x00", tracePath: "unused.csv" }, 8),
    toolCall("audit_schematic", { schematicPath: cleanPath, ref: "U1" }, 9),
    toolCall("audit_schematic", { pdfPath: "samples/bosch_bme280.pdf", schematicText: smokeText }, 10),
    toolCall("audit_schematic", { schematicPath: cleanPath, schematicText: cleanText }, 11),
    `Content-Length: ${Buffer.byteLength(exportRequest)}\r\n\r\n${exportRequest}`,
  ].join("\n"),
  timeout: 15_000,
});
assert.ifError(mcpProcess.error);
assert.equal(mcpProcess.status, 0, mcpProcess.stderr.toString());
const frameStart = mcpProcess.stdout.indexOf("Content-Length:");
assert.ok(frameStart > 0, "Expected a Content-Length response after the JSON lines");
const jsonLines = mcpProcess.stdout.subarray(0, frameStart).toString().trimEnd().split("\n");
const [initialized, listed, decoded, diffed, summary, pins, busTrace, inlineTrace, invalidTrace, auditPath, auditText, invalidAudit] = jsonLines.map(line => JSON.parse(line));
const headerEnd = mcpProcess.stdout.indexOf("\r\n\r\n", frameStart);
assert.ok(headerEnd > frameStart);
const payload = mcpProcess.stdout.subarray(headerEnd + 4);
assert.equal(mcpProcess.stdout.subarray(frameStart, headerEnd).toString(), `Content-Length: ${payload.length}`);
const exported = JSON.parse(payload.toString());
const replies = [initialized, listed, decoded, diffed, summary, pins, busTrace, inlineTrace, invalidTrace, auditPath, auditText, invalidAudit, exported];
assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3, 12, 4, 5, 6, 7, 8, 9, 10, 11, "KiCad µ"]);
for (const reply of replies) assert.equal(reply.jsonrpc, "2.0");
assert.equal(jsonLines.length, 12);
assert.equal(initialized.result.protocolVersion, "2025-11-25");
assert.deepEqual(initialized.result.capabilities, { tools: {} });
assert.deepEqual(listed.result.tools.map(tool => tool.name), ["parse_datasheet", "decode_hex", "diff_register_hex", "export_artifact", "list_pins", "disassemble_bus_trace", "audit_schematic"]);
assert.equal(diffed.result.structuredContent.changedFieldCount, 1);
assert.deepEqual(diffed.result.structuredContent.changedFields[0], { name: "AVG", bits: "11:9", msb: 11, lsb: 9, oldValue: 0, newValue: 4 });
assert.equal(diffed.result.structuredContent.unmappedChanged, false);
assert.deepEqual(auditPath.result.structuredContent, cleanAudit);
assert.deepEqual(auditText.result.structuredContent, smokeAudit);
assert.equal(invalidAudit.result.isError, true);
assert.match(invalidAudit.result.content[0].text, /exactly one of schematicText or schematicPath/);
assert.deepEqual(busTrace.result.structuredContent, inaReport);
assert.equal(inlineTrace.result.structuredContent.transactions[0].valueHex, "0x5449");
assert.equal(invalidTrace.result.isError, true);
assert.match(invalidTrace.result.content[0].text, /exactly one/);
assert.equal(decoded.result.structuredContent.register, "CONFIGURATION");
assert.deepEqual(decoded.result.structuredContent.fields.map(({ name, bits, value }) => [name, bits, value]), [
  ["RST", "15", 0], ["AVG", "11:9", 0], ["VBUSCT", "8:6", 4], ["VSHCT", "5:3", 4], ["MODE", "2:0", 7],
]);
assert.equal(decoded.result.structuredContent.cMacro,
  "uint16_t val = CONFIGURATION_VBUSCT(4) | CONFIGURATION_VSHCT(4) | CONFIGURATION_MODE(7) | 0x4000u; /* 0x4127 */");
assert.equal(summary.result.structuredContent.pinCount, 10);
assert.deepEqual(summary.result.structuredContent.topRegisters.find(reg => reg.name === "CONFIGURATION"), {
  name: tiCfg.name, offset: tiCfg.offset, bitWidth: tiCfg.bitWidth, reset: tiCfg.reset, page: tiCfg.page, fieldCount: tiCfg.fields.length,
});
assert.deepEqual(pins.result.structuredContent.pins.filter(pin => pin.name === "SDA").map(pin => [pin.pinNo, pin.electricalType, pin.page]), [[4, "bidirectional", 3]]);
assert.deepEqual(exported.result.content, [{ type: "text", text: tiSym }]);
console.log("MCP stdio smoke: six tools, bus trace and schematic path/text, INA226 decode and KiCad export (JSON lines + Content-Length).");

console.log("\nPASS: 12 real PDFs, KiCad/ERC/grid, CMSIS-SVD/XML/enums, C/Rust identifiers, bus disassembly, schematic audit, CLI, MCP stdio and engine parity.");
