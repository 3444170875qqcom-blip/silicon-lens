import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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
const bDiff = diffRegisterHex(ctrlMeas, "0x57", "0x74");
assert.equal(bDiff.changedCount, 2, "Bosch 0x57 -> 0x74 must detect 2 changed fields (OSRS_T & MODE)");
const boschRust = exportRustModule(bosch);
assert.ok(boschRust.includes("pub struct CtrlMeas(pub u8);") && boschRust.includes("pub const OFFSET: u32 = 0xf4;"), "Bosch 8-bit Rust struct invalid");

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

// 5. Texas Instruments ADS1115 (57p, 16-bit I2C ADC)
console.log("\n=== [5/9] Texas Instruments ADS1115 (16-bit I2C ADC) ===");
const ads = await parsePdfFile("samples/ti_ads1115.pdf");
console.log("TI ADS1115 meta:", ads.meta);
const adsCfg = ads.registers.find((r) => r.name === "CONFIG" && r.offset === "0x01");
assert.ok(adsCfg && adsCfg.bitWidth === 16 && adsCfg.fields.length === 9, `Expected ADS1115 CONFIG 16-bit with 9 fields, got ${adsCfg?.fields?.length}`);
const adsDec = decodeRegisterHex(adsCfg, "0x8583");
assert.equal(adsDec.OS, 1, "ADS1115 0x8583 OS[15] must be 1");
assert.equal(adsDec.PGA, 2, "ADS1115 0x8583 PGA[11:9] must be 2 (+/-2.048V)");
assert.equal(adsDec.DR, 4, "ADS1115 0x8583 DR[7:5] must be 4 (128 SPS)");
assert.equal(adsDec.COMP_QUE, 3, "ADS1115 0x8583 COMP_QUE[1:0] must be 3");

// 6. Texas Instruments INA219 (38p, 16-bit I2C Current Monitor)
console.log("\n=== [6/9] Texas Instruments INA219 (16-bit I2C Current Monitor) ===");
const ina219 = await parsePdfFile("samples/ti_ina219.pdf");
console.log("TI INA219 meta:", ina219.meta);
const ina219Cfg = ina219.registers.find((r) => r.name === "CONFIGURATION" && r.offset === "0x00");
assert.ok(ina219Cfg && ina219Cfg.bitWidth === 16 && ina219Cfg.fields.length === 6, `Expected INA219 CONFIGURATION 16-bit with 6 fields, got ${ina219Cfg?.fields?.length}`);
const ina219Dec = decodeRegisterHex(ina219Cfg, "0x399F");
assert.equal(ina219Dec.BRNG, 1, "INA219 0x399F BRNG[13] must be 1 (32V)");
assert.equal(ina219Dec.PG, 3, "INA219 0x399F PG[12:11] must be 3 (/8)");
assert.equal(ina219Dec.MODE, 7, "INA219 0x399F MODE[2:0] must be 7");

// 7. Analog Devices ADXL345 (36p, 8-bit 3-axis accelerometer)
console.log("\n=== [7/9] Analog Devices ADXL345 (8-bit MEMS Accelerometer) ===");
const adxl = await parsePdfFile("samples/adi_adxl345.pdf");
console.log("ADI ADXL345 meta:", adxl.meta);
assert.ok(adxl.meta.registerCount >= 25, `Expected >=25 ADXL345 regs, got ${adxl.meta.registerCount}`);
const adxlFmt = adxl.registers.find((r) => r.name === "DATA_FORMAT" && r.offset === "0x31");
assert.ok(adxlFmt && adxlFmt.bitWidth === 8 && adxlFmt.fields.length >= 5, "Expected ADXL345 DATA_FORMAT (0x31) bitfields");
const adxlDec = decodeRegisterHex(adxlFmt, "0x0B");
assert.equal(adxlDec.FULL_RES, 1, "ADXL345 DATA_FORMAT 0x0B FULL_RES[3] must be 1");
assert.equal(adxlDec.RANGE, 3, "ADXL345 DATA_FORMAT 0x0B RANGE[1:0] must be 3 (+/-16g)");

// 8. Microchip MCP23017 (42p, 8-bit 16-GPIO I2C Expander)
console.log("\n=== [8/9] Microchip MCP23017 (16-Bit I2C I/O Expander) ===");
const mcp = await parsePdfFile("samples/microchip_mcp23017.pdf");
console.log("Microchip MCP23017 meta:", mcp.meta);
assert.ok(mcp.meta.registerCount >= 20 && mcp.meta.bitfieldRegisterCount >= 20, "Expected >=20 MCP23017 bitfield regs");
assert.ok(mcp.meta.pinCount >= 24, `Expected >=24 MCP23017 pins, got ${mcp.meta.pinCount}`);
const iocon = mcp.registers.find((r) => r.name === "IOCON");
assert.ok(iocon && iocon.fields.some((f) => f.name === "BANK" && f.lsb === 7) && iocon.fields.some((f) => f.name === "SEQOP" && f.lsb === 5), "MCP23017 IOCON bitfields invalid");

// 9. NXP PCA9685 (52p, 16-Channel 12-Bit PWM LED/Servo Controller)
console.log("\n=== [9/9] NXP PCA9685 (16-Channel I2C PWM Controller) ===");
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
const dsCtrl = ds.registers.find((r) => r.name === "CONTROL" && r.offset === "0x0e");
assert.ok(dsCtrl && dsCtrl.fields.length === 8, `Expected DS3231 CONTROL 0x0e with 8 fields, got ${dsCtrl?.fields?.length}`);
const dsDec = decodeRegisterHex(dsCtrl, "0x1C");
assert.equal(dsDec.RS2, 1, "DS3231 CONTROL 0x1C RS2[4] must be 1");
assert.equal(dsDec.INTCN, 1, "DS3231 CONTROL 0x1C INTCN[2] must be 1");

console.log("\nALL 10-VENDOR, 12-CHIP REAL DATASHEET, RUST NO_STD, HEX DIFF & BITFIELD TESTS PASSED!");
