#!/usr/bin/env node
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildHardwareIndex, reconstructPageLines } from "../extension/lib/parser.js";
import {
  decodeRegisterHex, encodeBitfields, exportCHeader, exportRustModule,
  exportCMSIS_SVD, exportKiCadSymbol, exportKiCadPinCSV,
} from "../extension/lib/exporter.js";
import { listKiCadPins } from "../landing/engine/kicad-pins.js";
import { disassembleBusTrace } from "../extension/lib/bus_disassembler.js";
import { auditSchematicAgainstDatasheet } from "../extension/lib/schematic_auditor.js";

const exporters = new Map([
  ["c-header", exportCHeader], ["rust", exportRustModule], ["svd", exportCMSIS_SVD],
  ["kicad", exportKiCadSymbol], ["kicad-csv", exportKiCadPinCSV],
]);
const pdfPathSchema = { type: "string", minLength: 1, description: "Path to a local PDF. Absolute paths are recommended." };

function defineTool(name, description, properties, run, schema = {}) {
  return {
    name,
    description,
    inputSchema: {
      type: "object", properties: { pdfPath: pdfPathSchema, ...properties },
      required: ["pdfPath", ...Object.keys(properties)], additionalProperties: false,
      ...schema,
    },
    run,
  };
}

const tools = [
  defineTool("parse_datasheet", "Summarize a local semiconductor PDF with counts and sample registers and pins.", {}, index => ({
    meta: index.meta,
    registerCount: index.registers.length,
    pinCount: index.pins.length,
    specCount: index.specs.length,
    topRegisters: index.registers.slice(0, 12).map(({ name, offset, bitWidth, reset, page, fields }) => ({
      name, offset, bitWidth, reset, page, fieldCount: fields.length,
    })),
    topPins: listKiCadPins(index).slice(0, 12),
  })),
  defineTool("decode_hex", "Decode a register reading into datasheet bitfields and a C assignment using field macros.", {
    registerName: { type: "string", minLength: 1, description: "Register name, optionally prefixed with its peripheral and a dot." },
    hexValue: { type: "string", minLength: 1, description: "Unsigned hexadecimal register value, for example 0x4127." },
  }, decodeHex),
  defineTool("diff_register_hex", "Deterministically compare two hex readings (e.g. working vs failing board) against datasheet bitfields and unmapped/reserved bits with PDF page citation.", {
    registerName: { type: "string", minLength: 1, description: "Register name, optionally prefixed with its peripheral and a dot." },
    oldHex: { type: "string", minLength: 1, description: "Baseline/working unsigned hex value, for example 0x4127." },
    newHex: { type: "string", minLength: 1, description: "New/failing unsigned hex value, for example 0x4927." },
  }, diffRegisterHexTool),
  defineTool("export_artifact", "Generate a deterministic artifact from a local datasheet.", {
    format: { type: "string", enum: [...exporters.keys()] },
  }, (index, { format }) => exporters.get(format)(index)),
  defineTool("list_pins", "List parsed pins, KiCad electrical types, and datasheet page numbers.", {}, index => ({
    pins: listKiCadPins(index),
  })),
  defineTool("disassemble_bus_trace", "Decode a local I2C/SPI capture using the PDF register map and lint bus anomalies.", {
    traceText: { type: "string", minLength: 1, description: "Inline Saleae/Sigrok CSV or hex log." },
    tracePath: { type: "string", minLength: 1, description: "Path to a local capture file." },
    bus: { type: "string", enum: ["i2c", "spi"] },
    deviceAddress: { type: "string", minLength: 1, description: "I2C address filter, for example 0x40." },
    endian: { type: "string", enum: ["be", "le"] },
  }, async (index, { traceText, tracePath, bus, deviceAddress, endian }) => {
    const text = traceText ?? await readLocalFile(tracePath, "tracePath", "utf8");
    return disassembleBusTrace(index, text, { bus, deviceAddress, endian });
  }, { required: ["pdfPath"], oneOf: [{ required: ["traceText"] }, { required: ["tracePath"] }] }),
  defineTool("audit_schematic", "Audit a KiCad schematic or exported netlist against a local PDF datasheet.", {
    schematicText: { type: "string", minLength: 1, description: "Inline KiCad schematic or netlist S-expression." },
    schematicPath: { type: "string", minLength: 1, description: "Path to a local .kicad_sch or .net file." },
    ref: { type: "string", minLength: 1, description: "Target component reference, for example U1. Automatically matched when omitted." },
  }, async (index, { schematicText, schematicPath, ref }) => {
    const text = schematicText ?? await readLocalFile(schematicPath, "schematicPath", "utf8");
    return auditSchematicAgainstDatasheet(index, text, { ref });
  }, { required: ["pdfPath"], oneOf: [{ required: ["schematicText"] }, { required: ["schematicPath"] }] }),
];

function readLocalFile(file, label, encoding) {
  if (/^[\\/]{2}|^[a-z][a-z\d+.-]*:\/\//i.test(file)) throw new Error(label + " must be a local file path");
  return readFile(file, encoding);
}

async function parsePdf(pdfPath) {
  const bytes = new Uint8Array(await readLocalFile(pdfPath, "pdfPath"));
  const task = getDocument({ data: bytes, verbosity: 0 });
  const pages = [];
  try {
    const doc = await task.promise;
    for (let page = 1; page <= doc.numPages; page++) {
      const pdfPage = await doc.getPage(page);
      const { items } = await pdfPage.getTextContent();
      pages.push({ page, rows: reconstructPageLines(items) });
    }
  } finally {
    await task.destroy();
  }
  return buildHardwareIndex(pages, { fileName: path.basename(pdfPath) });
}

function decodeHex(index, { registerName, hexValue }) {
  const query = registerName.trim().toUpperCase();
  const matches = index.registers.filter(reg => reg.name.toUpperCase() === query
    || (reg.peripheral && `${reg.peripheral}.${reg.name}`.toUpperCase() === query));
  if (matches.length === 0) throw new Error(`Register not found: ${registerName}`);
  if (matches.length > 1) throw new Error(`Register name is ambiguous: ${registerName}. Use peripheral.register.`);
  const [reg] = matches;
  if (!reg.fields.length) throw new Error(`No bitfields found for register ${reg.name}`);

  const digits = /^(?:0x)?([\da-f]+(?:_[\da-f]+)*)$/i.exec(hexValue.trim());
  if (!digits) throw new Error("hexValue must be an unsigned hexadecimal string");
  const raw = BigInt(`0x${digits[1].replaceAll("_", "")}`);
  if (raw >= 1n << BigInt(reg.bitWidth)) throw new Error(`hexValue exceeds the ${reg.bitWidth}-bit register width`);
  const hex = `0x${raw.toString(16).toUpperCase().padStart(Math.ceil(reg.bitWidth / 4), "0")}`;
  const values = decodeRegisterHex(reg, hex);
  const fields = reg.fields.map(({ name, bits, msb, lsb }) => ({ name, bits, msb, lsb, value: values[name] }));
  const encoded = encodeBitfields(reg, values);
  const remaining = raw & ~encoded.value;
  let cMacro = encoded.cExpr;
  if (remaining && encoded.value) {
    const [assignment] = encoded.cExpr.split(";");
    cMacro = `${assignment} | 0x${remaining.toString(16).toUpperCase()}u; /* ${hex} */`;
  } else if (remaining) {
    cMacro = `${encoded.cType} val = ${hex}u;`;
  }
  return { register: reg.name, offset: reg.offset, bitWidth: reg.bitWidth, page: reg.page, hexValue: hex, fields, cMacro };
}

function diffRegisterHexTool(index, { registerName, oldHex, newHex }) {
  const query = registerName.trim().toUpperCase();
  const matches = index.registers.filter(reg => reg.name.toUpperCase() === query
    || (reg.peripheral && `${reg.peripheral}.${reg.name}`.toUpperCase() === query));
  if (matches.length === 0) throw new Error(`Register not found: ${registerName}`);
  if (matches.length > 1) throw new Error(`Register name is ambiguous: ${registerName}. Use peripheral.register.`);
  const [reg] = matches;
  if (!reg.fields.length) throw new Error(`No bitfields found for register ${reg.name}`);

  const parseUnsigned = (rawStr, label) => {
    const digits = /^(?:0x)?([\da-f]+(?:_[\da-f]+)*)$/i.exec(rawStr.trim());
    if (!digits) throw new Error(`${label} must be an unsigned hexadecimal string`);
    const v = BigInt(`0x${digits[1].replaceAll("_", "")}`);
    if (v >= 1n << BigInt(reg.bitWidth)) throw new Error(`${label} exceeds the ${reg.bitWidth}-bit register width`);
    const hex = `0x${v.toString(16).toUpperCase().padStart(Math.ceil(reg.bitWidth / 4), "0")}`;
    return { value: v, hex };
  };

  const oldP = parseUnsigned(oldHex, "oldHex");
  const newP = parseUnsigned(newHex, "newHex");
  const oldVals = decodeRegisterHex(reg, oldP.hex);
  const newVals = decodeRegisterHex(reg, newP.hex);

  let mappedMask = 0n;
  const changedFields = [];
  for (const f of reg.fields) {
    const width = BigInt(f.msb - f.lsb + 1);
    mappedMask |= ((1n << width) - 1n) << BigInt(f.lsb);
    if (oldVals[f.name] !== newVals[f.name]) {
      changedFields.push({ name: f.name, bits: f.bits, msb: f.msb, lsb: f.lsb, oldValue: oldVals[f.name], newValue: newVals[f.name] });
    }
  }
  const fullMask = (1n << BigInt(reg.bitWidth)) - 1n;
  const unmappedMask = fullMask & ~mappedMask;
  const unmappedOld = oldP.value & unmappedMask;
  const unmappedNew = newP.value & unmappedMask;
  const unmappedChanged = unmappedOld ^ unmappedNew;
  const fmt = (v) => `0x${v.toString(16).toUpperCase().padStart(Math.ceil(reg.bitWidth / 4), "0")}`;

  return {
    register: reg.name,
    offset: reg.offset,
    bitWidth: reg.bitWidth,
    page: reg.page,
    oldHex: oldP.hex,
    newHex: newP.hex,
    xorMask: fmt(oldP.value ^ newP.value),
    changedFieldCount: changedFields.length,
    changedFields,
    unmappedChanged: unmappedChanged !== 0n,
    unmappedOldHex: fmt(unmappedOld),
    unmappedNewHex: fmt(unmappedNew),
  };
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const textContent = text => [{ type: "text", text }];

async function callTool({ name, arguments: args }) {
  const tool = tools.find(candidate => candidate.name === name);
  try {
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    const { properties, required, oneOf } = tool.inputSchema;
    if (!isObject(args) || Object.keys(args).some(key => !Object.hasOwn(properties, key))) {
      throw new Error("Allowed arguments: " + Object.keys(properties).join(", "));
    }
    for (const key of new Set([...required, ...Object.keys(args)])) {
      const value = args[key];
      if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must be a non-empty string`);
      if (properties[key].enum && !properties[key].enum.includes(value)) {
        throw new Error(`${key} must be one of: ${properties[key].enum.join(", ")}`);
      }
    }
    if (oneOf && oneOf.filter(choice => choice.required.every(key => Object.hasOwn(args, key))).length !== 1) {
      throw new Error("Provide exactly one of " + oneOf.flatMap(choice => choice.required).join(" or "));
    }
    const result = await tool.run(await parsePdf(args.pdfPath), args);
    return typeof result === "string"
      ? { content: textContent(result) }
      : { content: textContent(JSON.stringify(result)), structuredContent: result };
  } catch (error) {
    return { content: textContent(error.message), isError: true };
  }
}

const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMessage(message) {
  const id = message?.id;
  const validId = id === null || typeof id === "string" || typeof id === "number";
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string"
      || (id !== undefined && !validId)) {
    return rpcError(validId ? id : null, -32600, "Invalid Request");
  }
  if (id === undefined) return; // Includes notifications/initialized.
  const { method, params } = message;
  if (params !== undefined && !isObject(params)) return rpcError(id, -32602, "Invalid params");

  let result;
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: protocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "siliconlens-mcp", version: "0.6.1" },
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
      break;
    case "tools/call":
      if (typeof params?.name !== "string") return rpcError(id, -32602, "Invalid params: tool name required");
      result = await callTool(params);
      break;
    default:
      return rpcError(id, -32601, "Method not found");
  }
  return { jsonrpc: "2.0", id, result };
}

function takeMessage(buffer, eof) {
  const newline = buffer.indexOf(10);
  if (newline < 0 && !eof) return null;
  const line = buffer.subarray(0, newline < 0 ? buffer.length : newline).toString().trim();
  if (!/^(?:Content-Length|Content-Type):/i.test(line)) {
    return { body: line, end: newline < 0 ? buffer.length : newline + 1, framed: false };
  }

  const framed = true;
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  const useCrlf = crlf >= 0 && (lf < 0 || crlf < lf);
  const headersEnd = useCrlf ? crlf : lf;
  const incomplete = eof ? { error: "Incomplete Content-Length frame", end: buffer.length, framed } : null;
  if (headersEnd < 0) return incomplete;
  const bodyStart = headersEnd + (useCrlf ? 4 : 2);
  const headers = buffer.subarray(0, headersEnd).toString().split(/\r?\n/);
  const lengths = headers.filter(header => /^Content-Length:/i.test(header));
  const length = Number(/^Content-Length:\s*(\d+)\s*$/i.exec(lengths[0])?.[1]);
  if (lengths.length !== 1 || !Number.isSafeInteger(length) || length <= 0) {
    return { error: "Invalid Content-Length header", end: bodyStart, framed };
  }
  const end = bodyStart + length;
  if (buffer.length < end) return incomplete;
  return { body: buffer.subarray(bodyStart, end).toString(), end, framed };
}

async function respond({ body, framed, error }) {
  let response;
  if (error) {
    response = rpcError(null, -32700, error);
  } else {
    if (!framed && !body) return;
    let message;
    try {
      message = JSON.parse(body);
    } catch (parseError) {
      response = rpcError(null, -32700, `Parse error: ${parseError.message}`);
    }
    if (!response) response = await handleMessage(message);
  }
  if (!response) return;
  const json = JSON.stringify(response);
  const output = framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : `${json}\n`;
  if (!process.stdout.write(output)) await once(process.stdout, "drain");
}

let pending = Buffer.alloc(0);
async function drainInput(eof = false) {
  while (pending.length) {
    const message = takeMessage(pending, eof);
    if (!message) break;
    pending = pending.subarray(message.end);
    await respond(message);
  }
}

for await (const chunk of process.stdin) {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  await drainInput();
}
await drainInput(true);
