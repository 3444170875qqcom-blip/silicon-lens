#!/usr/bin/env node
/**
 * SiliconLens CLI (v0.6.1) — 100% local, offline semiconductor datasheet parser.
 * Usage:
 *   siliconlens <datasheet.pdf> [--format summary|header|rust|svd|kicad|csv|json] [--out <file>] [--decode REG=HEX] [--diff REG=OLD:NEW]
 */
import fs from "node:fs";
import path from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { reconstructPageLines, buildHardwareIndex } from "../extension/lib/parser.js";
import { disassembleBusTrace, formatDisassemblyMarkdown } from "../extension/lib/bus_disassembler.js";
import { auditSchematicAgainstDatasheet, formatSchematicAuditMarkdown } from "../extension/lib/schematic_auditor.js";
import {
  decodeRegisterHex,
  diffRegisterHex,
  exportCHeader,
  exportRustModule,
  exportCMSIS_SVD,
  exportKiCadPinCSV,
  exportKiCadSymbol,
} from "../extension/lib/exporter.js";

function usage() {
  console.error(
    "Usage: siliconlens <datasheet.pdf> [--format summary|header|rust|svd|kicad|csv|json] [--out <path>] [--decode REG=0xHEX] [--diff REG=0xOLD:0xNEW]\n"
    + "       siliconlens <datasheet.pdf> --trace <file> [--bus i2c|spi] [--addr 0x40] [--endian be|le] [--format md|json] [--out <path>]"
    + "\n       siliconlens <datasheet.pdf> --audit-sch <file.kicad_sch|file.net> [--ref U1] [--format md|json] [--out <path>]"
  );
  process.exit(1);
}

const args = process.argv.slice(2);
if (!args.length || args.includes("-h") || args.includes("--help")) usage();

let pdfPath = "";
let format;
let outPath = "";
let decodeSpec = "";
let diffSpec = "";
let tracePath = "";
let schematicPath = "";
let ref;
const traceOptions = {};
const traceFlags = { "--bus": "bus", "--addr": "deviceAddress", "--endian": "endian" };

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--format" || a === "-f") {
    if (!args[i + 1] || args[i + 1].startsWith("-")) usage();
    format = args[++i].toLowerCase();
  }
  else if (a === "--out" || a === "-o") outPath = args[++i] || "";
  else if (a === "--decode" || a === "-d") decodeSpec = args[++i] || "";
  else if (a === "--diff") diffSpec = args[++i] || "";
  else if (a === "--trace" || a === "--audit-sch" || a === "--ref" || Object.hasOwn(traceFlags, a)) {
    if (!args[i + 1] || args[i + 1].startsWith("-")) usage();
    const value = args[++i];
    if (a === "--trace") tracePath = value;
    else if (a === "--audit-sch") schematicPath = value;
    else if (a === "--ref") ref = value;
    else traceOptions[traceFlags[a]] = value;
  }
  else if (!a.startsWith("-") && !pdfPath) pdfPath = a;
}

format ??= tracePath || schematicPath ? "md" : "summary";
if (((tracePath || schematicPath) && (decodeSpec || diffSpec || !["md", "json"].includes(format))) ||
    (tracePath && schematicPath) || (!schematicPath && ref) ||
    (!tracePath && Object.keys(traceOptions).length)) usage();
const isNetworkPath = file => /^[\\/]{2}|^[a-z][a-z\d+.-]*:\/\//i.test(file);
if ([pdfPath, tracePath, schematicPath, outPath].some(isNetworkPath)) {
  console.error("PDF, trace, schematic and output paths must be local file paths");
  process.exit(1);
}

if (!pdfPath || !fs.existsSync(pdfPath)) {
  console.error(`Error: PDF not found: ${pdfPath}`);
  process.exit(1);
}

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

if (decodeSpec) {
  const [regQuery, hexVal] = decodeSpec.split("=");
  const reg = index.registers.find(
    (r) => r.name.toUpperCase() === (regQuery || "").toUpperCase() || r.offset === (regQuery || "").toLowerCase()
  );
  if (!reg) {
    console.error(`Register not found: ${regQuery}`);
    process.exit(2);
  }
  const decoded = decodeRegisterHex(reg, hexVal || "0x0");
  console.log(JSON.stringify({ register: reg.name, offset: reg.offset, bitWidth: reg.bitWidth, input: hexVal, fields: decoded }, null, 2));
  process.exit(0);
}

if (diffSpec) {
  const [regQuery, pair] = diffSpec.split("=");
  const [oldHex, newHex] = (pair || "").split(":");
  const reg = index.registers.find(
    (r) => r.name.toUpperCase() === (regQuery || "").toUpperCase() || r.offset === (regQuery || "").toLowerCase()
  );
  if (!reg || !oldHex || !newHex) {
    console.error(`Invalid --diff spec (expected REG=0xOLD:0xNEW): ${diffSpec}`);
    process.exit(2);
  }
  const diff = diffRegisterHex(reg, oldHex, newHex);
  console.log(JSON.stringify(diff, null, 2));
  process.exit(0);
}

let output = "";
if (schematicPath) {
  try {
    const result = auditSchematicAgainstDatasheet(index, fs.readFileSync(schematicPath, "utf8"), { ref });
    output = format === "json" ? JSON.stringify(result, null, 2) : formatSchematicAuditMarkdown(result).trimEnd();
  } catch (error) {
    console.error("Schematic audit error: " + error.message);
    process.exit(2);
  }
} else if (tracePath) {
  try {
    const result = disassembleBusTrace(index, fs.readFileSync(tracePath, "utf8"), traceOptions);
    output = format === "json" ? JSON.stringify(result, null, 2) : formatDisassemblyMarkdown(result).trimEnd();
  } catch (error) {
    console.error("Trace error: " + error.message);
    process.exit(2);
  }
} else switch (format) {
  case "header":
  case "h":
    output = exportCHeader(index);
    break;
  case "rust":
  case "rs":
    output = exportRustModule(index);
    break;
  case "svd":
    output = exportCMSIS_SVD(index);
    break;
  case "kicad":
  case "sym":
    output = exportKiCadSymbol(index);
    break;
  case "csv":
    output = exportKiCadPinCSV(index);
    break;
  case "json":
    output = JSON.stringify({ meta: index.meta, registers: index.registers, pins: index.pins, specs: index.specs }, null, 2);
    break;
  case "summary":
  default:
    output = JSON.stringify(
      {
        meta: index.meta,
        sampleRegisters: index.registers.slice(0, 12).map((r) => ({
          name: r.name,
          offset: r.offset,
          bitWidth: r.bitWidth,
          reset: r.reset,
          fieldCount: r.fields.length,
          page: r.page,
        })),
        samplePins: index.pins.slice(0, 12).map((p) => ({ pinNo: p.pinNo, name: p.name, type: p.type, page: p.page })),
      },
      null,
      2
    );
    break;
}

if (outPath) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, output, "utf8");
  console.log(`Wrote ${format} -> ${outPath} (${Buffer.byteLength(output, "utf8")} bytes)`);
} else {
  process.stdout.write(output + "\n");
}
