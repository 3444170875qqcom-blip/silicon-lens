import { parseFieldEnumerations } from "./exporter.js";

const hex = (value, digits = 1) => "0x" + value.toString(16).toUpperCase().padStart(digits, "0");
const byteHex = value => hex(value, 2).slice(2);
const invalid = (row, message) => new Error('Trace line ' + row.number + ': ' + message);

function unsigned(text, radix, max) {
  if (typeof text === "number") return Number.isInteger(text) && text >= 0 && text <= max ? text : NaN;
  if (typeof text !== "string" || !/^(?:0x[\da-f]+|[\da-f]+)$/i.test(text)) return NaN;
  if (radix === 10 && !/^(?:0x[\da-f]+|\d+)$/i.test(text)) return NaN;
  const value = /^0x/i.test(text) ? Number(text) : Number.parseInt(text, radix);
  return value <= max ? value : NaN;
}

function bytes(text, radix, row, label) {
  if (!text || text === "-") return [];
  return text.split(/[\s,]+/).map(token => {
    const value = unsigned(token, radix, 0xff);
    if (Number.isNaN(value)) throw invalid(row, 'Invalid ' + label + ' byte ' + token);
    return value;
  });
}

function timestamp(text, row) {
  if (!text) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) throw invalid(row, 'Invalid timestamp ' + text);
  return value;
}

function csvCells(row) {
  const pattern = /[ \t]*(?:"((?:[^"]|"")*)"|([^",]*?))[ \t]*(,|$)/gy;
  const cells = [];
  for (;;) {
    const cell = pattern.exec(row.text);
    if (!cell) throw invalid(row, "Invalid CSV quoting");
    cells.push((cell[1]?.replaceAll('""', '"') ?? cell[2]).trim());
    if (cell[3] === "") return cells;
  }
}

function csvRows(rows, headers) {
  return rows.slice(1).map(row => {
    const cells = csvCells(row);
    if (cells.length !== headers.length) throw invalid(row, 'Expected ' + headers.length + ' CSV columns');
    return { ...row, values: Object.fromEntries(headers.map((key, idx) => [key, cells[idx]])) };
  });
}

function acknowledged(value, row) {
  if (!value || /^(?:true|1|ack|yes|acknowledged)$/i.test(value)) return true;
  if (/^(?:false|0|nack|nak|no|not acknowledged)$/i.test(value)) return false;
  throw invalid(row, "Invalid I2C acknowledgement " + value);
}
const i2cRead = value => /^(?:true|1|read|r)$/i.test(value);
const explicitlyWrite = value => /^(?:false|0|write|w)$/i.test(value);

function parseI2cCsv(rows) {
  const transactions = [];
  const analyzers = new Map();

  function finish(analyzer, boundary) {
    const { frame, pointers } = analyzer;
    analyzer.frame = null;
    if (frame?.deviceAddr == null) return;
    const { payload, direction, deviceAddr, source, timestampSec, addressAck } = frame;
    if (boundary?.values.type.toLowerCase() === "stop") source.push(boundary.text);
    // The controller NACKs the final byte of a completed read to terminate it.
    const ack = addressAck && payload.every((item, idx) =>
      item.ack || (direction === "R" && boundary && idx === payload.length - 1));
    const allBytes = payload.map(item => item.value);
    const offset = direction === "W" ? allBytes[0] : pointers.get(deviceAddr)?.offset;
    if (direction === "W" && offset !== undefined) {
      if (addressAck && payload[0].ack) {
        pointers.set(deviceAddr, { offset, source: allBytes.length === 1 ? source : [] });
      }
      if (allBytes.length === 1 && ack) return;
    }
    const pointerSource = direction === "R" ? pointers.get(deviceAddr)?.source ?? [] : [];
    transactions.push({
      position: frame.position, timestampSec, bus: "I2C", deviceAddr, direction, offset,
      dataBytes: direction === "W" ? allBytes.slice(1) : allBytes,
      ack, rawLine: pointerSource.concat(source).join("\n"),
    });
  }

  for (const row of rows) {
    const { name, type, start_time, ack, address, read, data } = row.values;
    if (!analyzers.has(name)) analyzers.set(name, { frame: null, pointers: new Map() });
    const analyzer = analyzers.get(name);
    const event = type.toLowerCase().replace(/[\s-]+/g, "_");
    switch (event) {
      case "start":
      case "repeated_start":
      case "restart":
        finish(analyzer, row);
        analyzer.frame = { position: row.number, timestampSec: timestamp(start_time, row), source: [row.text], payload: [] };
        break;
      case "address": {
        // An export can begin at the address frame if the start event was outside the selected range.
        if (analyzer.frame?.deviceAddr != null) finish(analyzer, row);
        analyzer.frame ??= { position: row.number, timestampSec: timestamp(start_time, row), source: [], payload: [] };
        const deviceAddr = unsigned(address, 10, 0x3ff);
        if (Number.isNaN(deviceAddr)) throw invalid(row, "Invalid I2C device address");
        if (!i2cRead(read) && !explicitlyWrite(read)) throw invalid(row, "Invalid I2C read flag");
        Object.assign(analyzer.frame, { deviceAddr, direction: i2cRead(read) ? "R" : "W", addressAck: acknowledged(ack, row) });
        analyzer.frame.source.push(row.text);
        break;
      }
      case "data": {
        if (analyzer.frame?.deviceAddr == null) throw invalid(row, "I2C data frame has no address");
        const values = bytes(data, 10, row, "I2C data");
        if (values.length !== 1) throw invalid(row, "Expected one byte per I2C data frame");
        analyzer.frame.payload.push({ value: values[0], ack: acknowledged(ack, row) });
        analyzer.frame.source.push(row.text);
        break;
      }
      case "stop":
        finish(analyzer, row);
        break;
      default:
        // Saleae error frames do not describe register activity.
        if (event !== "error") throw invalid(row, 'Unknown I2C frame type ' + type);
    }
  }
  for (const analyzer of analyzers.values()) finish(analyzer, null);
  return transactions;
}

function parseSpiCsv(rows, headers, readMask) {
  const transactions = [];
  const frames = new Map();
  const hasChipSelect = new Set(rows.filter(({ values }) =>
    /^(?:enable|disable|cs assert|cs deassert)$/i.test(values.type ?? "")).map(({ values }) => values.name));
  const radix = headers.includes("packet id") ? 16 : 10;

  function finish(name) {
    const frame = frames.get(name);
    frames.delete(name);
    if (!frame?.words.length) return;
    const command = frame.words[0].mosi;
    if (command == null) throw invalid(frame.row, "SPI command byte needs MOSI");
    const direction = command & readMask ? "R" : "W";
    const lane = direction === "R" ? "miso" : "mosi";
    const dataBytes = frame.words.slice(1).map(word => word[lane]);
    if (dataBytes.includes(undefined)) throw invalid(frame.row, 'SPI ' + direction + ' payload needs ' + lane.toUpperCase());
    transactions.push({
      position: frame.row.number, timestampSec: frame.timestampSec, bus: "SPI", deviceAddr: null,
      direction, offset: command & ~readMask, spiAddressMask: readMask, dataBytes, ack: true,
      rawLine: frame.source.join("\n"),
    });
  }

  for (const row of rows) {
    const { name, type, mosi, miso, start_time, "time [s]": time, "packet id": packetId } = row.values;
    const event = type?.toLowerCase();
    if (/^(?:enable|cs assert)$/.test(event)) {
      finish(name);
      continue;
    }
    if (/^(?:disable|cs deassert)$/.test(event)) {
      finish(name);
      continue;
    }
    if (!mosi && !miso) continue;
    if (frames.get(name)?.packetId !== packetId) finish(name);
    if (!frames.has(name)) {
      frames.set(name, { packetId, row, timestampSec: timestamp(start_time ?? time, row), source: [], words: [] });
    }
    const frame = frames.get(name);
    const tx = bytes(mosi, radix, row, "MOSI");
    const rx = bytes(miso, radix, row, "MISO");
    frame.source.push(row.text);
    for (let i = 0; i < Math.max(tx.length, rx.length); i++) frame.words.push({ mosi: tx[i], miso: rx[i] });
    if (!packetId && !hasChipSelect.has(name)) finish(name);
  }
  for (const name of frames.keys()) finish(name);
  return transactions;
}

function parseHexLog(rows, defaultBus, readMask) {
  const grammar = /^(?:(?:\[([^\]]+)\]|(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)s?)\s+)?(?:(I2C|SPI)\s+)?(W|R)(?:\s|$)(.*)$/i;
  return rows.map(row => {
    const match = grammar.exec(row.text);
    if (!match) throw invalid(row, "Expected a hex log transaction such as W 0x40: 0x00 0x41 0x27");
    const [, bracketTime, bareTime, explicitBus, operation, body] = match;
    const bus = explicitBus?.toUpperCase() ?? (body.includes(":") ? "I2C" : defaultBus ?? "I2C");
    const direction = operation.toUpperCase();
    const ack = !/\b(?:NACK|NAK)\b/i.test(body);
    const tokens = body.replace(/\b(?:NACK|NAK|ACK)\b/gi, "").replace(/[[\]()]/g, "").trim();
    const addressMatch = /^((?:0x)?[\da-f]+)(?:\s*:\s*|\s+|$)/i.exec(tokens);
    if (bus === "I2C" && !addressMatch) throw invalid(row, "Expected an I2C device address");
    const deviceAddr = bus === "I2C" ? unsigned(addressMatch[1], 16, 0x3ff) : null;
    if (Number.isNaN(deviceAddr)) throw invalid(row, "Invalid I2C device address");
    const payload = (bus === "I2C" ? tokens.slice(addressMatch[0].length) : tokens).trim();
    const [first, afterArrow, extra] = payload.split(/\s*->\s*/);
    const [offset, ...inline] = bytes(first, 16, row, "register/payload");
    if (extra !== undefined || (afterArrow !== undefined && (direction !== "R" || offset === undefined || inline.length))) {
      throw invalid(row, "Expected R device: register -> data");
    }
    if (offset === undefined && (ack || bus === "SPI")) throw invalid(row, "Expected a register offset");
    return {
      position: row.number, timestampSec: timestamp(bracketTime?.replace(/s$/i, "") ?? bareTime, row),
      bus, deviceAddr, direction, offset, dataBytes: afterArrow === undefined ? inline : bytes(afterArrow, 16, row, "read data"),
      spiAddressMask: bus === "SPI" ? readMask : undefined,
      ack: bus === "SPI" || ack, rawLine: row.text,
    };
  });
}

function parseTransactions(rawText, options) {
  if (typeof rawText !== "string") throw new TypeError("Trace must be text");
  const { bus, deviceAddress, endian = "be", spiReadMask = 0x80 } = options;
  const wantedBus = bus?.toUpperCase();
  if (wantedBus !== undefined && wantedBus !== "I2C" && wantedBus !== "SPI") throw new RangeError("bus must be i2c or spi");
  if (endian !== "be" && endian !== "le") throw new RangeError("endian must be be or le");
  const address = deviceAddress === undefined ? null : unsigned(deviceAddress, 10, 0x3ff);
  if (Number.isNaN(address)) throw new RangeError("deviceAddress must be a decimal or 0x-prefixed I2C address");
  const readMask = unsigned(spiReadMask, 10, 0xff);
  if (!readMask || (readMask & (readMask - 1))) throw new RangeError("spiReadMask must select one bit in a byte");

  const rows = rawText.split(/\r\n?|\n/).map((text, i) => ({ text: text.trim(), number: i + 1 }))
    .filter(({ text }) => text && !text.startsWith("#") && !text.startsWith("//"));
  if (!rows.length) return [];

  let transactions;
  const headers = rows[0].text.includes(",") ? csvCells(rows[0]).map(cell => cell.toLowerCase()) : [];
  if (["type", "address", "read", "data"].every(key => headers.includes(key))) {
    transactions = parseI2cCsv(csvRows(rows, headers));
  } else if (["mosi", "miso"].every(key => headers.includes(key))) {
    transactions = parseSpiCsv(csvRows(rows, headers), headers, readMask);
  } else {
    transactions = parseHexLog(rows, wantedBus, readMask);
  }
  return transactions.filter(tx => (!wantedBus || tx.bus === wantedBus) &&
    (address === null || tx.bus === "SPI" || tx.deviceAddr === address))
    .sort((a, b) => a.position - b.position);
}

function normalize(tx, index, endian, offset = tx.offset) {
  const { timestampSec, bus, deviceAddr, direction, dataBytes, ack, rawLine } = tx;
  const orderedBytes = endian === "le" ? dataBytes.toReversed() : dataBytes;
  return {
    index, timestampSec, bus, deviceAddr, direction, regOffsetHex: offset == null ? null : hex(offset, 2),
    dataBytes, valueHex: orderedBytes.length ? "0x" + orderedBytes.map(byteHex).join("") : null, ack, rawLine,
  };
}

/**
 * Parse Saleae I2C/SPI frames, packetized SPI CSV, or a plain hex log.
 * Indices are zero-based in capture order. Addresses are numeric, with null
 * for SPI, and missing timestamps or register pointers are also null.
 */
export function parseBusTrace(rawText, options = {}) {
  return parseTransactions(rawText, options).map((tx, idx) => normalize(tx, idx, options.endian));
}

const reservedField = name => /^(?:RESERVED|RSVD|RES|RESV)(?:_|\d|$)/i.test(name);
const maskFor = width => (1n << BigInt(width)) - 1n;

function reservedBits(reg, raw) {
  let documented = 0n;
  let reserved = 0n;
  for (const field of reg.fields) {
    const mask = maskFor(field.width) << BigInt(field.lsb);
    if (reservedField(field.name)) reserved |= mask;
    else documented |= mask;
  }
  // A value documented as set at reset is evidence for an undocumented bit.
  const reset = /^0x[\da-f]+$/i.test(reg.reset) ? BigInt(reg.reset) : 0n;
  const undocumented = reg.fields.length ? ~(documented | reset) : 0n;
  return raw & (reserved | undocumented) & maskFor(reg.bitWidth);
}

function decodedFields(reg, raw) {
  const fieldNames = new Set(reg.fields.map(field => field.name.toUpperCase()));
  const description = reg.description ?? "";
  const markers = [...description.matchAll(/(?:^|[\s;])([A-Z][A-Z0-9_]*)\s*:\s*/gi)]
    .filter(marker => fieldNames.has(marker[1].toUpperCase()));
  const fieldDescriptions = new Map(markers.map((marker, idx) => [
    marker[1].toUpperCase(), description.slice(marker.index + marker[0].length, markers[idx + 1]?.index),
  ]));
  return reg.fields.map(field => {
    const { name, bits, msb, lsb, width } = field;
    const value = (raw >> BigInt(lsb)) & maskFor(width);
    const fieldDescription = fieldDescriptions.get(name.toUpperCase()) ?? (reg.fields.length === 1 ? description : "");
    const label = parseFieldEnumerations(field).get(value)
      ?? parseFieldEnumerations({ width, description: fieldDescription }).get(value)
      ?? null;
    return { name, bits, msb, lsb, value: Number(value), valueHex: hex(value), label };
  });
}

function isReadOnly(reg) {
  const abbreviation = /^(?:R|RO|R\/O)$/i;
  const phrase = /\bread[-\s]+only\b/i;
  const access = reg.access?.trim();
  if (access) return abbreviation.test(access) || phrase.test(access);
  const description = reg.description?.trim();
  return abbreviation.test(description) || phrase.test(description);
}

/** Match captured registers to the PDF index and lint transactions. */
export function disassembleBusTrace(index, rawText, options = {}) {
  const offsets = new Map();
  for (const reg of index.registers) {
    if (!/^0x[\da-f]+$/i.test(reg.offset)) continue;
    const offset = Number(reg.offset);
    if (!offsets.has(offset)) offsets.set(offset, []);
    offsets.get(offset).push(reg);
  }
  const anomalies = [];
  const transactions = parseTransactions(rawText, options).map((frame, txIndex) => {
    const direct = offsets.get(frame.offset);
    // Some PDFs include the SPI read bit in every published address (e.g. BME280).
    const alias = frame.spiAddressMask === undefined ? undefined : offsets.get(frame.offset ^ frame.spiAddressMask);
    const candidates = direct ?? alias ?? [];
    const reg = candidates.length === 1 ? candidates[0] : null;
    const offset = reg ? Number(reg.offset) : frame.offset;
    const tx = normalize(frame, txIndex, options.endian, offset);
    const registerName = reg?.name ?? null;
    const page = reg?.page ?? null;
    const emit = (severity, code, message) => anomalies.push({ severity, code, message, txIndex, registerName, page });
    const { direction, ack, regOffsetHex, valueHex, dataBytes } = tx;
    const location = reg ? reg.name + ' (' + regOffsetHex + ', p.' + page + ')' : regOffsetHex ?? "Unknown register";
    if (tx.bus === "I2C" && !ack) emit("error", "NACK", 'I2C device ' + hex(tx.deviceAddr, 2) + ' did not acknowledge the transfer.');
    if (!reg) {
      let message = 'No register at ' + regOffsetHex + ' in the parsed datasheet.';
      if (regOffsetHex === null) message = "No register pointer was captured for this transfer.";
      else if (candidates.length > 1) message = 'Register offset ' + regOffsetHex + ' is ambiguous in the parsed datasheet.';
      emit("warning", "UNKNOWN_REGISTER", message);
    }
    const expected = reg ? Math.ceil(reg.bitWidth / 8) : null;
    const complete = reg && dataBytes.length === expected;
    if (reg && (ack || dataBytes.length) && !complete) {
      emit("error", "WIDTH_MISMATCH", reg.name + ' is ' + reg.bitWidth + '-bit (' + expected + ' bytes); captured ' + dataBytes.length + '.');
    }
    if (reg && direction === "W" && dataBytes.length && isReadOnly(reg)) {
      emit("error", "WRITE_TO_READ_ONLY", 'Write attempted to read-only register ' + reg.name + '.');
    }
    const raw = complete ? BigInt(valueHex) : null;
    const fields = raw === null ? [] : decodedFields(reg, raw);
    if (raw !== null && direction === "W") {
      const reserved = reservedBits(reg, raw);
      if (reserved) emit("warning", "RESERVED_BIT_NONZERO", reg.name + ' has non-zero reserved or undocumented bits (' + hex(reserved, Math.ceil(reg.bitWidth / 4)) + ').');
    }
    const arrow = direction === "W" ? " <= " : " => ";
    const fieldText = fields.map(field => field.name + '=' + field.value).join(", ");
    const summary = location + arrow + (valueHex ?? "no data") + (fieldText ? ' [' + fieldText + ']' : "");
    return { ...tx, registerName, page, bitWidth: reg?.bitWidth ?? null, fields, summary };
  });
  const errors = anomalies.filter(a => a.severity === "error").length;
  return {
    transactions, anomalies,
    summary: {
      transactions: transactions.length,
      matchedRegisters: transactions.filter(tx => tx.registerName !== null).length,
      errors, warnings: anomalies.length - errors,
    },
  };
}

function markdownText(value) {
  return value.replace(/[\r\n]+/g, " ").replace(/([\\|*_[\]~!`])/g, "\\$1").replace(/<(?![=])/g, "&lt;");
}

/** Render the structured analysis for an issue, code review, or debugging session. */
export function formatDisassemblyMarkdown(result) {
  const { transactions, anomalies, summary } = result;
  const lines = ["# Bus trace disassembly", "",
    "| Transactions | Matched registers | Errors | Warnings |", "| ---: | ---: | ---: | ---: |",
    '| ' + summary.transactions + ' | ' + summary.matchedRegisters + ' | ' + summary.errors + ' | ' + summary.warnings + ' |',
    "", "## Timeline", "", "| # | Time (s) | Bus | Device | R/W | Decode |", "| ---: | ---: | --- | --- | --- | --- |"];
  for (const tx of transactions) {
    const device = tx.deviceAddr === null ? "—" : hex(tx.deviceAddr, 2);
    const labels = tx.fields.filter(field => field.label).map(field => field.name + ': ' + field.label);
    const detail = markdownText(tx.summary + (labels.length ? ' (' + labels.join("; ") + ')' : ""));
    lines.push('| ' + tx.index + ' | ' + (tx.timestampSec ?? "—") + ' | ' + tx.bus + ' | ' + device + ' | ' + tx.direction + ' | ' + detail + ' |');
  }
  lines.push("", "## Anomalies", "");
  if (!anomalies.length) lines.push("None.");
  for (const anomaly of anomalies) {
    const page = anomaly.page == null ? "" : ' (p. ' + anomaly.page + ')';
    lines.push('- **' + anomaly.severity.toUpperCase() + ' · ' + anomaly.code + '** (#' + anomaly.txIndex + ')' + page + ' — ' + markdownText(anomaly.message));
  }
  return lines.join("\n") + "\n";
}
