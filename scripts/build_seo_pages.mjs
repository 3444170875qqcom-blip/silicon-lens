#!/usr/bin/env node
/**
 * SiliconLens Programmatic SEO Generator
 * Parses every *.pdf in samples/ using the exact local parser & exporters from extension/lib/,
 * emits standalone interactive chip pages into landing/chips/<slug>.html,
 * updates landing/sitemap.xml, and injects the live directory into landing/index.html.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as pdfjs from "../node_modules/pdfjs-dist/legacy/build/pdf.mjs";
import { reconstructPageLines, buildHardwareIndex } from "../extension/lib/parser.js";
import {
  registerExportPlan,
  exportCHeader,
  exportCMSIS_SVD,
  exportKiCadPinCSV,
  exportKiCadSymbol,
} from "../extension/lib/exporter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SAMPLES_DIR = path.join(ROOT, "samples");
const LANDING_DIR = path.join(ROOT, "landing");
const CHIPS_DIR = path.join(LANDING_DIR, "chips");
const SITE_ORIGIN = (process.env.SITE_ORIGIN || "https://3444170875qqcom-blip.github.io/silicon-lens").replace(/\/+$/, "");

const CHIP_METADATA = {
  "ti_ina226.pdf": {
    slug: "ti-ina226",
    vendor: "Texas Instruments",
    part: "INA226",
    subtitle: "36V Bi-Directional I2C Current/Power Monitor (16-bit Registers)",
    keywords: "INA226 register calculator, INA226 0x4127 decoder, INA226 KiCad symbol, INA226 CMSIS SVD",
    defaultReg: "CONFIGURATION",
    defaultHex: "0x4127",
  },
  "bosch_bme280.pdf": {
    slug: "bosch-bme280",
    vendor: "Bosch Sensortec",
    part: "BME280",
    subtitle: "I2C/SPI Combined Humidity, Pressure & Temperature Sensor (8-bit Registers)",
    keywords: "BME280 ctrl_meas calculator, BME280 0xF4 bitfields, BME280 KiCad symbol, BME280 C header",
    defaultReg: "CTRL_MEAS",
    defaultHex: "0x57",
  },
  "esp32-c3_datasheet_en.pdf": {
    slug: "esp32-c3",
    vendor: "Espressif",
    part: "ESP32-C3",
    subtitle: "RISC-V Wi-Fi & Bluetooth 5 (LE) MCU Pinout, KiCad Symbol & Electrical Limits",
    keywords: "ESP32-C3 pinout CSV, ESP32-C3 KiCad symbol, ESP32-C3 datasheet electrical ratings",
    defaultReg: null,
    defaultHex: null,
  },
  "ti_ads1115.pdf": {
    slug: "ti-ads1115",
    vendor: "Texas Instruments",
    part: "ADS1115",
    subtitle: "16-Bit 860-SPS 4-Channel I2C ADC with PGA & Comparator (16-bit Registers)",
    keywords: "ADS1115 config register calculator, ADS1115 0x8583 decoder, ADS1115 MUX PGA bitfields, ADS1115 C header",
    defaultReg: "CONFIG",
    defaultHex: "0x8583",
  },
  "ti_ina219.pdf": {
    slug: "ti-ina219",
    vendor: "Texas Instruments",
    part: "INA219",
    subtitle: "26V Zero-Drift Bi-Directional I2C Current & Power Monitor (16-bit Registers)",
    keywords: "INA219 configuration register 0x399F calculator, INA219 BADC SADC bitfields, INA219 KiCad symbol",
    defaultReg: "CONFIGURATION",
    defaultHex: "0x399F",
  },
  "adi_adxl345.pdf": {
    slug: "adi-adxl345",
    vendor: "Analog Devices",
    part: "ADXL345",
    subtitle: "3-Axis ±16g Digital I2C/SPI MEMS Accelerometer (8-bit Registers)",
    keywords: "ADXL345 DATA_FORMAT calculator, ADXL345 POWER_CTL 0x2D bitfields, ADXL345 CMSIS SVD, ADXL345 C header",
    defaultReg: "DATA_FORMAT",
    defaultHex: "0x0B",
  },
  "microchip_mcp23017.pdf": {
    slug: "microchip-mcp23017",
    vendor: "Microchip",
    part: "MCP23017",
    subtitle: "16-Bit I2C I/O Expander with Serial Interface (8-bit Registers & 28-Pin KiCad Symbol)",
    keywords: "MCP23017 IOCON register calculator, MCP23017 IODIRA 0x00, MCP23017 KiCad symbol, MCP23017 pinout CSV",
    defaultReg: "IOCON",
    defaultHex: "0x20",
  },
  "nxp_pca9685.pdf": {
    slug: "nxp-pca9685",
    vendor: "NXP",
    part: "PCA9685",
    subtitle: "16-Channel 12-Bit PWM Fm+ I2C-Bus LED & Servo Controller (8-bit Registers)",
    keywords: "PCA9685 MODE1 0x00 calculator, PCA9685 MODE2 bitfields, PCA9685 KiCad symbol, PCA9685 C header",
    defaultReg: "MODE1",
    defaultHex: "0x21",
  },
  "invensense_mpu6050.pdf": {
    slug: "invensense-mpu6050",
    vendor: "TDK / InvenSense",
    part: "MPU-6050",
    subtitle: "6-Axis MEMS Gyroscope + Accelerometer I2C Register Map & Bitfield Calculator (8-bit Registers)",
    keywords: "MPU6050 PWR_MGMT_1 0x6B calculator, MPU6050 GYRO_CONFIG 0x1B, MPU6050 ACCEL_CONFIG 0x1C, MPU6050 C header",
    defaultReg: "PWR_MGMT_1",
    defaultHex: "0x01",
  },
  "nordic_nrf24l01p.pdf": {
    slug: "nordic-nrf24l01p",
    vendor: "Nordic Semiconductor",
    part: "nRF24L01+",
    subtitle: "2.4 GHz Ultra-Low-Power SPI RF Transceiver Register Bitfield Calculator & Pinout (8-bit Registers)",
    keywords: "nRF24L01+ CONFIG 0x00 calculator, nRF24L01+ RF_SETUP 0x06 bitfields, nRF24L01+ EN_AA, nRF24L01+ C header",
    defaultReg: "CONFIG",
    defaultHex: "0x0E",
  },
  "maxim_ds3231.pdf": {
    slug: "maxim-ds3231",
    vendor: "Maxim Integrated",
    part: "DS3231",
    subtitle: "Extremely Accurate I2C RTC with Integrated TCXO (Control 0x0E & Status 0x0F Bitfield Calculator)",
    keywords: "DS3231 Control 0x0E register calculator, DS3231 Status 0x0F OSF EN32kHz bitfields, DS3231 C header",
    defaultReg: "CONTROL",
    defaultHex: "0x1C",
  },
  "rp2040-datasheet.pdf": {
    slug: "rp2040",
    vendor: "Raspberry Pi",
    part: "RP2040",
    subtitle: "Dual-Core Cortex-M0+ MCU Register Bitfield Calculator, Pinout & SVD Preview",
    keywords: "RP2040 register bitfield calculator, RP2040 KiCad symbol, RP2040 C header macros",
    defaultReg: null,
    defaultHex: null,
  },
};

function cleanControlChars(str) {
  return String(str ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function escapeHtml(str) {
  return cleanControlChars(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj) {
  return cleanControlChars(JSON.stringify(obj)).replace(/<\//g, "<\\/");
}

function inferMeta(fileName) {
  if (CHIP_METADATA[fileName]) return CHIP_METADATA[fileName];
  const base = fileName.replace(/\.pdf$/i, "");
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const part = base.replace(/[_-]+/g, " ").toUpperCase();
  return {
    slug,
    vendor: "Semiconductor Datasheet",
    part,
    subtitle: "Local Register Bitfield Calculator, Pinout Table & KiCad / SVD Export",
    keywords: `${part} register calculator, ${part} KiCad symbol, ${part} pinout CSV`,
    defaultReg: null,
    defaultHex: null,
  };
}

function inferKiCadElectricalType(pin) {
  const name = (pin.name || "").trim();
  const vtype = (pin.type || "").trim();
  if (/^(?:VDD|VCC|GND|VSS|IOVDD|DVDD|AVDD|VREG|VBAT|VS|VDDIO|POWER)[A-Z0-9_]*$/i.test(name) || /^(?:power|ground|pwr)$/i.test(vtype)) {
    return "power_in";
  }
  if (/\b(?:i\/o|io|bidirectional|gpio|open-drain input\/output)\b/i.test(vtype) || /^SDA$/i.test(name)) {
    return "bidirectional";
  }
  if (/\b(?:output|out)\b/i.test(vtype)) return "output";
  if (/\b(?:input|in)\b/i.test(vtype)) return "input";
  if (/\b(?:nc|no connect)\b/i.test(vtype)) return "no_connect";
  return "passive";
}

async function parsePdfFile(pdfPath) {
  const t0 = performance.now();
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
  const index = buildHardwareIndex(pages, { fileName: path.basename(pdfPath) });
  const parseMs = Math.max(1, Math.round(performance.now() - t0));
  return { index, parseMs };
}

function pickCalculatorRegisters(index, defaultRegName) {
  const withFields = (index.registers || []).filter((r) => r.fields && r.fields.length >= 2);
  if (!withFields.length) return [];
  const sorted = [...withFields];
  if (defaultRegName) {
    sorted.sort((a, b) => {
      const aMatch = a.name.toUpperCase() === defaultRegName.toUpperCase() ? 0 : 1;
      const bMatch = b.name.toUpperCase() === defaultRegName.toUpperCase() ? 0 : 1;
      return aMatch - bMatch;
    });
  }
  return sorted.slice(0, 40).map((r) => ({
    name: r.name,
    peripheral: r.peripheral || "",
    offset: r.offset || "unknown offset",
    bitWidth: r.bitWidth || 32,
    reset: r.reset || "",
    page: r.page,
    description: cleanControlChars(r.description || "").slice(0, 140),
    fields: r.fields.map((f) => ({
      name: f.name,
      bits: f.bits,
      lsb: f.lsb,
      width: f.width,
      reset: f.reset || "",
      access: f.access || "",
      description: cleanControlChars(f.description || "").slice(0, 90),
    })),
  }));
}

function buildChipHtml(entry, allEntries) {
  const { meta, index, parseMs } = entry;
  const calcRegs = pickCalculatorRegisters(index, meta.defaultReg);
  const hasCalc = calcRegs.length > 0;
  const hasRegs = (index.registers || []).length > 0;
  const hasPins = (index.pins || []).length > 0;

  const { regs, report } = registerExportPlan(index);
  const cHeaderText = regs.length ? cleanControlChars(exportCHeader(index)) : "";
  const svdText = regs.length ? cleanControlChars(exportCMSIS_SVD(index)) : "";
  const kicadSymText = hasPins ? cleanControlChars(exportKiCadSymbol(index)) : "";
  const kicadCsvText = hasPins ? cleanControlChars(exportKiCadPinCSV(index)) : "";

  const exportSnippets = {};
  if (cHeaderText) {
    exportSnippets.cheader = {
      label: "C Header (.h)",
      filename: `${meta.slug}_regs.h`,
      meta: `${meta.vendor} ${meta.part} · ${report}`,
      code: cHeaderText,
    };
  }
  if (svdText) {
    exportSnippets.svd = {
      label: "CMSIS-SVD (.svd)",
      filename: `${meta.slug}.draft.svd`,
      meta: `Draft: supply missing peripheral bases before import. ${report}`,
      code: svdText,
    };
  }
  if (kicadSymText) {
    exportSnippets.kicad = {
      label: "KiCad 7/8 (.kicad_sym)",
      filename: `${meta.slug}.kicad_sym`,
      meta: `${index.pins.length} pins placed on 2.54 mm schematic grid`,
      code: kicadSymText,
    };
  }
  if (kicadCsvText) {
    exportSnippets.csv = {
      label: "Pinout CSV (.csv)",
      filename: `${meta.slug}_pinout.csv`,
      meta: `KiCad / Altium / Excel table with inferred electrical types`,
      code: kicadCsvText,
    };
  }
  const exportKeys = Object.keys(exportSnippets);

  const pageTitle = hasCalc
    ? `${meta.vendor} ${meta.part} Register Bitfield Calculator, Pinout & KiCad Symbol — SiliconLens`
    : `${meta.vendor} ${meta.part} Pinout CSV, KiCad Symbol & Electrical Limits — SiliconLens`;

  const pageDesc = `Free offline-deterministic ${meta.vendor} ${meta.part} datasheet tool: ${index.meta.registerCount} registers (${index.meta.bitfieldRegisterCount} bitfield tables), ${index.meta.pinCount} pins, C header, CMSIS-SVD, and KiCad 7/8 .kicad_sym extracted directly from the ${index.meta.totalPages}-page official PDF.`;

  const pinRowsHtml = (index.pins || []).slice(0, 64).map((p) => {
    const kType = inferKiCadElectricalType(p);
    return `<tr>
      <td class="mono">${escapeHtml(p.pinNo ?? "—")}</td>
      <td class="mono strong">${escapeHtml(p.name)}</td>
      <td>${escapeHtml(p.type || "—")}</td>
      <td class="mono">${escapeHtml(kType)}</td>
      <td>${escapeHtml((p.functions || "").slice(0, 120))}</td>
      <td class="mono">p.${escapeHtml(p.page)}</td>
    </tr>`;
  }).join("\n");

  const regRowsHtml = (index.registers || []).slice(0, 40).map((r) => {
    const fPreview = (r.fields || []).slice(0, 5).map((f) => `${f.name}[${f.bits}]`).join(", ");
    return `<tr>
      <td class="mono">${escapeHtml(r.offset || "—")}</td>
      <td class="mono strong">${escapeHtml(r.peripheral ? `${r.peripheral}_${r.name}` : r.name)}</td>
      <td class="mono">${escapeHtml(r.bitWidth || 32)}-bit</td>
      <td class="mono">${escapeHtml(r.reset || "—")}</td>
      <td class="mono dim">${escapeHtml(fPreview || (r.description || "").slice(0, 80))}</td>
      <td class="mono">p.${escapeHtml(r.page)}</td>
    </tr>`;
  }).join("\n");

  const otherChipsHtml = allEntries
    .filter((o) => o.meta.slug !== meta.slug)
    .map((o) => `<a class="chip-link" href="./${escapeHtml(o.meta.slug)}.html">
      <div class="chip-link-title">${escapeHtml(o.meta.vendor)} ${escapeHtml(o.meta.part)}</div>
      <div class="chip-link-meta">${o.index.meta.registerCount} regs · ${o.index.meta.pinCount} pins · ${o.index.meta.totalPages}p PDF</div>
    </a>`)
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDesc)}" />
  <meta name="keywords" content="${escapeHtml(meta.keywords)}" />
  <style>
    :root {
      --paper: #f7f4ee;
      --paper-2: #efeae0;
      --ink: #16191c;
      --ink-dim: #525962;
      --line: #d7d0c3;
      --dark: #111315;
      --dark-2: #191d21;
      --gold: #8c5e1a;
      --gold-bright: #d49a3a;
      --green: #4fb37c;
      --serif: Georgia, "Times New Roman", serif;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      --mono: "JetBrains Mono", "Cascadia Mono", Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--paper); color: var(--ink); font-family: var(--sans); font-size: 15px; line-height: 1.6; }
    .wrap { max-width: 1000px; margin: 0 auto; padding: 0 22px; }
    header { border-bottom: 1px solid var(--line); padding: 16px 0; }
    .nav { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
    .logo { font-family: var(--mono); font-weight: 700; font-size: 15px; color: var(--ink); text-decoration: none; display: inline-flex; align-items: center; gap: 9px; }
    .logo-sq { width: 13px; height: 13px; border: 2px solid var(--gold); background: linear-gradient(135deg, var(--gold) 0 42%, transparent 42%); }
    .nav-links { display: flex; gap: 18px; font-size: 13.5px; color: var(--ink-dim); flex-wrap: wrap; }
    .nav-links a { color: inherit; text-decoration: none; }
    .nav-links a:hover { color: var(--ink); }

    .hero { padding: 42px 0 34px; border-bottom: 1px solid var(--line); }
    .crumb { font-family: var(--mono); font-size: 12px; color: var(--gold); margin-bottom: 10px; }
    .crumb a { color: inherit; text-decoration: none; }
    h1 { font-family: var(--serif); font-size: clamp(28px, 4.5vw, 42px); line-height: 1.15; font-weight: 400; margin: 0 0 12px; }
    .lead { color: var(--ink-dim); font-size: 16px; max-width: 760px; margin: 0 0 22px; }

    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 1px; background: var(--line); border: 1px solid var(--line); }
    .stat { background: var(--paper); padding: 13px 16px; }
    .stat-v { font-family: var(--mono); font-size: 18px; font-weight: 700; }
    .stat-k { font-size: 12px; color: var(--ink-dim); }

    section.band { padding: 38px 0; border-bottom: 1px solid var(--line); }
    h2 { font-family: var(--serif); font-size: 24px; font-weight: 400; margin: 0 0 8px; }
    .sec-sub { color: var(--ink-dim); margin: 0 0 18px; font-size: 14.5px; }

    .calc-panel { background: var(--dark); color: #e6eaee; border: 1px solid #262b31; border-radius: 4px; padding: 18px; }
    .calc-top { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; border-bottom: 1px solid #262b31; padding-bottom: 12px; margin-bottom: 14px; }
    .calc-sel { background: #191d21; color: #e6eaee; border: 1px solid #303740; font-family: var(--mono); font-size: 13px; padding: 6px 10px; border-radius: 2px; max-width: 100%; }
    .calc-dec { display: flex; gap: 8px; align-items: center; }
    .calc-dec input { background: #191d21; border: 1px solid #303740; color: var(--gold-bright); font-family: var(--mono); padding: 6px 9px; font-size: 13px; width: 145px; border-radius: 2px; }
    .calc-dec button, .btn-mini { background: var(--gold-bright); color: #111315; border: none; font-family: var(--mono); font-weight: 700; font-size: 12px; padding: 6px 11px; border-radius: 2px; cursor: pointer; }
    .btn-mini.ghost { background: transparent; color: #c7d0d9; border: 1px solid #39424d; font-weight: 500; }
    .calc-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; margin-bottom: 14px; }
    .cf { background: var(--dark-2); border: 1px solid #2a3138; padding: 10px; border-radius: 3px; }
    .cf-bits { font-family: var(--mono); font-size: 11px; color: #8c96a1; }
    .cf-name { font-family: var(--mono); font-weight: 700; font-size: 13px; margin: 2px 0 6px; word-break: break-word; }
    .cf input { width: 100%; background: #111315; border: 1px solid #303740; color: var(--gold-bright); font-family: var(--mono); padding: 5px 7px; font-size: 13px; border-radius: 2px; }
    .calc-res { background: #0b0d0f; border: 1px solid #6b4c1a; padding: 12px 14px; font-family: var(--mono); border-radius: 3px; }
    .calc-res-hex { font-size: 16px; font-weight: 700; color: var(--gold-bright); }
    .calc-res-bin { font-size: 12px; color: #8c96a1; margin: 3px 0; word-break: break-all; }
    .calc-res-c { font-size: 12.5px; color: var(--green); word-break: break-all; }

    .demo-box { background: var(--dark); color: #e6eaee; border: 1px solid #262b31; border-radius: 4px; overflow: hidden; }
    .demo-bar { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: var(--dark-2); border-bottom: 1px solid #262b31; gap: 10px; flex-wrap: wrap; }
    .demo-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .dtab { background: transparent; border: 1px solid #303740; color: #9aa4af; font-family: var(--mono); font-size: 12px; padding: 4px 10px; border-radius: 2px; cursor: pointer; }
    .dtab.active { border-color: var(--gold-bright); color: var(--gold-bright); background: rgba(212, 154, 58, 0.12); }
    .demo-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .demo-meta { font-family: var(--mono); font-size: 11.5px; color: #8c96a1; padding: 8px 14px 0; }
    pre.demo-code { margin: 0; padding: 14px 16px 18px; font-family: var(--mono); font-size: 12px; line-height: 1.5; max-height: 400px; overflow: auto; color: #dce3ea; }

    .filter-input { width: 100%; max-width: 340px; padding: 8px 11px; margin-bottom: 12px; border: 1px solid var(--line); background: #fff; font-family: var(--mono); font-size: 13px; border-radius: 3px; }
    .tbl-wrap { overflow-x: auto; border: 1px solid var(--line); background: #fff; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 11px; border-bottom: 1px solid #ece6da; vertical-align: top; }
    th { background: var(--paper-2); font-family: var(--mono); font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.4px; color: var(--ink-dim); }
    .mono { font-family: var(--mono); }
    .strong { font-weight: 700; }
    .dim { color: var(--ink-dim); font-size: 12px; }

    .cta-box { background: var(--paper-2); border: 1px solid var(--gold); padding: 24px; display: flex; justify-content: space-between; align-items: center; gap: 20px; flex-wrap: wrap; }
    .cta-box h3 { font-family: var(--serif); font-size: 22px; font-weight: 400; margin: 0 0 6px; }
    .cta-box p { margin: 0; color: var(--ink-dim); font-size: 14px; max-width: 600px; }
    .btn { display: inline-block; padding: 11px 18px; font-weight: 600; font-size: 14px; text-decoration: none; border-radius: 3px; background: var(--ink); color: var(--paper); border: 1px solid var(--ink); }

    .chip-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .chip-link { display: block; border: 1px solid var(--line); background: #fff; padding: 14px; text-decoration: none; color: inherit; }
    .chip-link:hover { border-color: var(--gold); }
    .chip-link-title { font-family: var(--mono); font-weight: 700; font-size: 14px; margin-bottom: 4px; }
    .chip-link-meta { font-size: 12.5px; color: var(--ink-dim); }
    footer { padding: 24px 0 38px; font-size: 13px; color: var(--ink-dim); }
  </style>
</head>
<body>
  <header>
    <div class="wrap nav">
      <a class="logo" href="../index.html"><span class="logo-sq"></span>SiliconLens</a>
      <nav class="nav-links">
        ${hasCalc ? '<a href="#calculator">Bitfield Calculator</a>' : ""}
        ${exportKeys.length ? '<a href="#exports">C / SVD / KiCad Exports</a>' : ""}
        ${hasPins ? '<a href="#pinout">Pinout Table</a>' : ""}
        <a href="../index.html#pricing">Chrome Side Panel</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="wrap">
        <div class="crumb"><a href="../index.html">SiliconLens</a> / Chips / ${escapeHtml(meta.part)}</div>
        <h1>${escapeHtml(meta.vendor)} ${escapeHtml(meta.part)} — ${hasCalc ? "Register Bitfield Calculator &amp; KiCad / SVD Preview" : "Pinout CSV &amp; KiCad Symbol Preview"}</h1>
        <p class="lead">${escapeHtml(meta.subtitle)}. Parsed locally from the official ${index.meta.totalPages}-page datasheet PDF (${escapeHtml(index.meta.fileName)}) using local page extraction and indexing.</p>
        <div class="stats">
          <div class="stat"><div class="stat-v">${index.meta.totalPages} pages</div><div class="stat-k">Official PDF parsed locally</div></div>
          <div class="stat"><div class="stat-v">${index.meta.registerCount}</div><div class="stat-k">Registers (${index.meta.bitfieldRegisterCount} bitfield tables)</div></div>
          <div class="stat"><div class="stat-v">${index.meta.pinCount}</div><div class="stat-k">Pins with KiCad electrical types</div></div>
          <div class="stat"><div class="stat-v">${index.meta.specCount}</div><div class="stat-k">Electrical limits indexed</div></div>
        </div>
      </div>
    </section>

    ${hasCalc ? `<section id="calculator" class="band">
      <div class="wrap">
        <h2>Interactive ${escapeHtml(meta.part)} Bitfield Calculator</h2>
        <p class="sec-sub">Paste a raw hex reading from your logic analyzer or JTAG debugger to decode every bitfield, or edit field values to generate exact hex, grouped binary, and a ready-to-paste C expression.</p>
        <div class="calc-panel">
          <div class="calc-top">
            <select id="regSelect" class="calc-sel" aria-label="Select register"></select>
            <div class="calc-dec">
              <input id="hexInput" type="text" placeholder="0x0000" aria-label="Hex value to decode" />
              <button id="btnDecode" type="button">Decode Hex</button>
            </div>
          </div>
          <div id="regDesc" class="dim" style="color:#9aa4af;margin-bottom:12px;"></div>
          <div class="calc-fields" id="calcFields"></div>
          <div class="calc-res">
            <div class="calc-res-hex" id="outHex">0x0000</div>
            <div class="calc-res-bin" id="outBin"></div>
            <div class="calc-res-c" id="outC"></div>
          </div>
        </div>
      </div>
    </section>` : ""}

    ${exportKeys.length ? `<section id="exports" class="band">
      <div class="wrap">
        <h2>Real Generated Outputs (${escapeHtml(meta.part)})</h2>
        <p class="sec-sub">Direct untouched output from SiliconLens v0.4 local exporters. Copy or download directly into your firmware or KiCad 7/8 schematic library.</p>
        <div class="demo-box">
          <div class="demo-bar">
            <div class="demo-tabs" id="expTabs">
              ${exportKeys.map((k, idx) => `<button class="dtab${idx === 0 ? " active" : ""}" data-key="${k}" type="button">${escapeHtml(exportSnippets[k].label)}</button>`).join("")}
            </div>
            <div class="demo-actions">
              <button id="btnCopyExp" class="btn-mini ghost" type="button">Copy</button>
              <button id="btnDlExp" class="btn-mini" type="button">Download</button>
            </div>
          </div>
          <div class="demo-meta" id="expMeta"></div>
          <pre class="demo-code" id="expCode"></pre>
        </div>
      </div>
    </section>` : ""}

    ${hasPins ? `<section id="pinout" class="band">
      <div class="wrap">
        <h2>${escapeHtml(meta.part)} Pinout &amp; Inferred KiCad Types (${index.pins.length} pins)</h2>
        <p class="sec-sub">Filter by pin number, signal name, or peripheral function. Every row links back to its exact datasheet page.</p>
        <input id="pinFilter" class="filter-input" type="search" placeholder="Filter pins (e.g. SDA, VDD, GPIO, SPI)..." />
        <div class="tbl-wrap">
          <table id="pinTable">
            <thead><tr><th>Pin</th><th>Name</th><th>Vendor Type</th><th>KiCad Type</th><th>Function / Notes</th><th>Page</th></tr></thead>
            <tbody>${pinRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </section>` : ""}

    ${hasRegs ? `<section id="registers" class="band">
      <div class="wrap">
        <h2>${escapeHtml(meta.part)} Register Map Preview (${Math.min(index.registers.length, 40)} of ${index.registers.length})</h2>
        <p class="sec-sub">Extracted register addresses, bit widths, reset defaults, and bitfield slices with source datasheet page citations.</p>
        <div class="tbl-wrap">
          <table>
            <thead><tr><th>Offset</th><th>Register</th><th>Width</th><th>Reset</th><th>Bitfields / Summary</th><th>Page</th></tr></thead>
            <tbody>${regRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </section>` : ""}

    <section class="band">
      <div class="wrap">
        <div class="cta-box">
          <div>
            <h3>Need this for any datasheet — including confidential NDA PDFs?</h3>
            <p>SiliconLens runs 100% locally inside Chrome Side Panel. Use Parse / Sniff on DigiKey/TI/Mouser, right-click any hex value on GitHub to decode bitfields, and export C headers, CMSIS-SVD, and KiCad 7/8 symbols offline.</p>
          </div>
          <a class="btn" href="../index.html#pricing">Get SiliconLens</a>
        </div>
      </div>
    </section>

    <section class="band">
      <div class="wrap">
        <h2>More Free Online Chip Calculators &amp; KiCad Previews</h2>
        <div class="chip-grid">${otherChipsHtml}</div>
      </div>
    </section>
  </main>

  <footer>
    <div class="wrap" style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px;">
      <span>Generated locally by SiliconLens v0.4 · Zero cloud upload</span>
      <span><a href="../index.html" style="color:inherit;">Back to SiliconLens Home</a></span>
    </div>
  </footer>

  <script>
    const CALC_REGS = ${safeJsonForScript(calcRegs)};
    const DEFAULT_HEX = ${safeJsonForScript(meta.defaultHex || "")};
    const EXPORTS = ${safeJsonForScript(exportSnippets)};

    function cIdent(s) {
      return String(s || "REG").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\\d)/, "_$1").toUpperCase();
    }

    if (CALC_REGS.length) {
      const sel = document.getElementById("regSelect");
      const fieldsHost = document.getElementById("calcFields");
      const hexIn = document.getElementById("hexInput");
      const regDesc = document.getElementById("regDesc");
      let activeReg = CALC_REGS[0];
      let baseValue = 0n;
      let state = {};
      let inputMap = {};

      CALC_REGS.forEach((r, idx) => {
        const opt = document.createElement("option");
        opt.value = String(idx);
        const full = r.peripheral ? r.peripheral + "_" + r.name : r.name;
        opt.textContent = full + " (" + r.offset + " · " + r.bitWidth + "-bit · p." + r.page + ")";
        sel.appendChild(opt);
      });

      function renderCalcOutput() {
        const width = activeReg.bitWidth || 32;
        const prefix = activeReg.peripheral ? cIdent(activeReg.peripheral) + "_" + cIdent(activeReg.name) : cIdent(activeReg.name);
        let preserved = baseValue;
        let acc = 0n;
        const parts = [];
        for (const f of activeReg.fields) {
          const maxV = (1n << BigInt(f.width)) - 1n;
          preserved &= ~(maxV << BigInt(f.lsb));
          let v = BigInt(Math.trunc(state[f.name]));
          if (v < 0n) v = 0n;
          if (v > maxV) v = maxV;
          state[f.name] = Number(v);
          if (inputMap[f.name]) inputMap[f.name].value = String(v);
          acc |= (v & maxV) << BigInt(f.lsb);
          if (v !== 0n) {
            parts.push(prefix + "_" + cIdent(f.name) + "(" + (v <= 9n ? v.toString() : "0x" + v.toString(16).toUpperCase() + "u") + ")");
          }
        }
        acc |= preserved;
        if (preserved) parts.unshift("0x" + preserved.toString(16).toUpperCase() + "u");
        const hexDigits = Math.ceil(width / 4);
        const hex = "0x" + acc.toString(16).toUpperCase().padStart(hexDigits, "0");
        const bin = acc.toString(2).padStart(width, "0").replace(/(.{4})(?=.)/g, "$1 ");
        const cType = width <= 8 ? "uint8_t" : width <= 16 ? "uint16_t" : "uint32_t";
        document.getElementById("outHex").textContent = hex + "  (" + width + "-bit)";
        document.getElementById("outBin").textContent = "BIN: " + bin;
        document.getElementById("outC").textContent = parts.length
          ? cType + " val = " + parts.join(" | ") + "; /* " + hex + " */"
          : cType + " val = " + hex + "u;";
      }

      function decodeHexString(raw) {
        const s = String(raw || "").trim().replace(/_/g, "");
        if (!s) return;
        let num = 0n;
        try {
          num = (/^0x/i.test(s) || /[a-f]/i.test(s)) ? BigInt(s.startsWith("0x") || s.startsWith("0X") ? s : "0x" + s) : BigInt(s);
        } catch { return; }
        if (num < 0n || num >= 1n << BigInt(activeReg.bitWidth)) return;
        baseValue = num;
        for (const f of activeReg.fields) {
          const mask = (1n << BigInt(f.width)) - 1n;
          state[f.name] = Number((num >> BigInt(f.lsb)) & mask);
        }
        renderCalcOutput();
      }

      function mountReg(idx, initialHex) {
        activeReg = CALC_REGS[idx];
        baseValue = 0n;
        state = {};
        inputMap = {};
        fieldsHost.innerHTML = "";
        regDesc.textContent = (activeReg.description ? activeReg.description + " · " : "") + "Datasheet p." + activeReg.page + (activeReg.reset ? " · Reset " + activeReg.reset : "");
        for (const f of activeReg.fields) {
          state[f.name] = 0;
          const box = document.createElement("div");
          box.className = "cf";
          const maxV = Math.pow(2, f.width) - 1;
          box.innerHTML = '<div class="cf-bits">[' + f.bits + '] · max ' + maxV + '</div><div class="cf-name">' + f.name + '</div>';
          const inp = document.createElement("input");
          inp.type = "number";
          inp.min = "0";
          inp.max = String(maxV);
          inp.value = "0";
          inp.addEventListener("input", () => { state[f.name] = Number(inp.value) || 0; renderCalcOutput(); });
          inputMap[f.name] = inp;
          box.appendChild(inp);
          fieldsHost.appendChild(box);
        }
        const seed = initialHex || activeReg.reset || "";
        hexIn.value = seed;
        if (seed && /^0x[0-9a-f]+$/i.test(seed)) decodeHexString(seed);
        else renderCalcOutput();
      }

      sel.addEventListener("change", () => mountReg(Number(sel.value), ""));
      document.getElementById("btnDecode").addEventListener("click", () => decodeHexString(hexIn.value));
      mountReg(0, DEFAULT_HEX);
    }

    const expKeys = Object.keys(EXPORTS);
    if (expKeys.length) {
      let curKey = expKeys[0];
      const codeEl = document.getElementById("expCode");
      const metaEl = document.getElementById("expMeta");
      function setExpTab(k) {
        curKey = k;
        document.querySelectorAll("#expTabs .dtab").forEach((b) => b.classList.toggle("active", b.dataset.key === k));
        codeEl.textContent = EXPORTS[k].code;
        metaEl.textContent = EXPORTS[k].meta;
      }
      document.querySelectorAll("#expTabs .dtab").forEach((b) => b.addEventListener("click", () => setExpTab(b.dataset.key)));
      document.getElementById("btnCopyExp").addEventListener("click", async (e) => {
        try {
          await navigator.clipboard.writeText(EXPORTS[curKey].code);
          e.target.textContent = "Copied";
          setTimeout(() => { e.target.textContent = "Copy"; }, 1200);
        } catch (error) { metaEl.textContent = "Clipboard write failed: " + error.message; }
      });
      document.getElementById("btnDlExp").addEventListener("click", () => {
        const item = EXPORTS[curKey];
        const blob = new Blob([item.code], { type: "text/plain;charset=utf-8" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = item.filename;
        a.click();
        URL.revokeObjectURL(a.href);
      });
      setExpTab(curKey);
    }

    const pinFilter = document.getElementById("pinFilter");
    if (pinFilter) {
      pinFilter.addEventListener("input", () => {
        const q = pinFilter.value.trim().toLowerCase();
        document.querySelectorAll("#pinTable tbody tr").forEach((tr) => {
          tr.style.display = !q || tr.textContent.toLowerCase().includes(q) ? "" : "none";
        });
      });
    }
  </script>
</body>
</html>
`;
}

function buildSitemapXml(entries) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    `  <url>\n    <loc>${SITE_ORIGIN}/</loc>\n    <lastmod>${today}</lastmod>\n    <priority>1.0</priority>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/playground.html</loc>\n    <lastmod>${today}</lastmod>\n    <priority>0.95</priority>\n  </url>`,
    ...entries.map((e) =>
      `  <url>\n    <loc>${SITE_ORIGIN}/chips/${e.meta.slug}.html</loc>\n    <lastmod>${today}</lastmod>\n    <priority>0.8</priority>\n  </url>`
    ),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

function injectDirectoryIntoLanding(entries) {
  const landingPath = path.join(LANDING_DIR, "index.html");
  let html = fs.readFileSync(landingPath, "utf8");
  const startMark = "<!-- SEO_CHIPS_START -->";
  const endMark = "<!-- SEO_CHIPS_END -->";
  const cards = entries.map((e) => {
    const tag = e.index.meta.bitfieldRegisterCount > 0 ? "Bitfield Calc + KiCad + SVD" : "Pinout CSV + KiCad Symbol";
    return `          <a class="chip-card" href="./chips/${escapeHtml(e.meta.slug)}.html">
            <div class="chip-card-tag">${escapeHtml(tag)}</div>
            <div class="chip-card-title">${escapeHtml(e.meta.vendor)} ${escapeHtml(e.meta.part)}</div>
            <div class="chip-card-meta">${e.index.meta.registerCount} regs · ${e.index.meta.pinCount} pins · ${e.index.meta.totalPages}p PDF</div>
          </a>`;
  }).join("\n");

  const block = `${startMark}\n        <div class="chip-dir">\n${cards}\n        </div>\n        ${endMark}`;
  if (html.includes(startMark) && html.includes(endMark)) {
    const re = new RegExp(`${startMark}[\\s\\S]*?${endMark}`);
    html = html.replace(re, block);
    fs.writeFileSync(landingPath, html, "utf8");
    return true;
  }
  return false;
}

async function main() {
  fs.mkdirSync(CHIPS_DIR, { recursive: true });
  const pdfFiles = fs.readdirSync(SAMPLES_DIR).filter((f) => /\.pdf$/i.test(f)).sort();
  if (!pdfFiles.length) {
    throw new Error(`No PDF files found in ${SAMPLES_DIR}`);
  }

  const entries = [];
  for (const fileName of pdfFiles) {
    const pdfPath = path.join(SAMPLES_DIR, fileName);
    const meta = inferMeta(fileName);
    const { index, parseMs } = await parsePdfFile(pdfPath);
    entries.push({ fileName, meta, index, parseMs });
  }

  for (const entry of entries) {
    const outPath = path.join(CHIPS_DIR, `${entry.meta.slug}.html`);
    const html = buildChipHtml(entry, entries);
    fs.writeFileSync(outPath, html, "utf8");
    const sizeKb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
    console.log(`[SEO] wrote landing/chips/${entry.meta.slug}.html (${sizeKb} KB, ${entry.index.meta.registerCount} regs, ${entry.index.meta.pinCount} pins, ${entry.parseMs} ms)`);
  }

  const sitemapPath = path.join(LANDING_DIR, "sitemap.xml");
  fs.writeFileSync(sitemapPath, buildSitemapXml(entries), "utf8");
  console.log(`[SEO] wrote landing/sitemap.xml (${entries.length + 2} URLs)`);

  const updatedLanding = injectDirectoryIntoLanding(entries);
  console.log(`[SEO] landing/index.html chip directory injected=${updatedLanding}`);
}

main().catch((err) => {
  console.error("[SEO] build failed:", err);
  process.exit(1);
});
