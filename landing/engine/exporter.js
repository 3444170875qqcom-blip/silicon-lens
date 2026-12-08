// SiliconLens v0.6.0 — Engineering Exporters, Bidirectional Bitfield Calculator & Hex Diff
// Exports: Width-aware C headers (.h), Rust #![no_std] modules (.rs), ARM CMSIS-SVD (.svd), KiCad 7/8 (.kicad_sym), Pinout CSV, Clean Markdown, Token-trimmed AI Context.

function cIdent(s) {
  const name = (s || "")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return /^\d/.test(name) ? `SL_${name}` : name || "UNNAMED";
}

function uniqueIdentifier(base, used, names = name => [name]) {
  let name = base;
  let suffix = 2;
  while (names(name).some(candidate => used.has(candidate))) name = `${base}_${suffix++}`;
  for (const candidate of names(name)) used.add(candidate);
  return name;
}

function oneLine(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ");
}

function cComment(text) {
  return oneLine(text).replace(/\*\//g, "* /");
}

function csvEscape(v) {
  const s = String(v ?? "").replace(/\r?\n/g, " ");
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Encode interactive bitfield values into exact Hex, grouped Binary, and ready-to-paste C expression.
 */
export function encodeBitfields(reg, valuesMap = {}) {
  const width = reg?.bitWidth || 32;
  const prefix = reg?.peripheral ? `${cIdent(reg.peripheral)}_${cIdent(reg.name)}` : cIdent(reg?.name || "REG");
  let acc = 0n;
  const exprParts = [];

  for (const f of reg?.fields || []) {
    const rawVal = valuesMap[f.name];
    const maxVal = (1n << BigInt(f.width)) - 1n;
    let v = 0n;
    if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
      try {
        v = BigInt(rawVal);
      } catch {
        v = 0n;
      }
    }
    if (v < 0n) v = 0n;
    if (v > maxVal) v = maxVal;
    acc |= (v & maxVal) << BigInt(f.lsb);
    if (v !== 0n) {
      exprParts.push(`${prefix}_${cIdent(f.name)}(${v <= 9n ? v.toString() : "0x" + v.toString(16).toUpperCase() + "u"})`);
    }
  }

  const hexDigits = Math.ceil(width / 4);
  const hex = "0x" + acc.toString(16).toUpperCase().padStart(hexDigits, "0");
  const binRaw = acc.toString(2).padStart(width, "0");
  const binGrouped = binRaw.replace(/(.{4})(?=.)/g, "$1 ");
  const cType = width <= 8 ? "uint8_t" : width <= 16 ? "uint16_t" : "uint32_t";
  const cExpr = exprParts.length
    ? `${cType} val = ${exprParts.join(" | ")}; /* ${hex} */`
    : `${cType} val = ${hex}u;`;

  return { value: acc, hex, bin: binGrouped, width, cType, cExpr };
}

/**
 * Decode a raw hex or decimal register reading (e.g. "0x4127") back into per-bitfield values.
 */
export function decodeRegisterHex(reg, rawInput) {
  const s = String(rawInput || "").trim().replace(/_/g, "");
  if (!s) return {};
  let num = 0n;
  try {
    num = /^0x/i.test(s) || /[a-fA-F]/.test(s)
      ? BigInt(s.startsWith("0x") || s.startsWith("0X") ? s : "0x" + s)
      : BigInt(s);
  } catch {
    return null;
  }
  const out = {};
  for (const f of reg?.fields || []) {
    const mask = (1n << BigInt(f.width)) - 1n;
    out[f.name] = Number((num >> BigInt(f.lsb)) & mask);
  }
  return out;
}

/**
 * Diff two raw hex/decimal register dumps (e.g. logic-analyzer before/after capture) bitfield by bitfield.
 */
export function diffRegisterHex(reg, beforeRaw, afterRaw) {
  const before = decodeRegisterHex(reg, beforeRaw);
  const after = decodeRegisterHex(reg, afterRaw);
  if (!before || !after) return null;
  const changed = [];
  const unchanged = [];
  for (const f of reg?.fields || []) {
    const bVal = before[f.name] ?? 0;
    const aVal = after[f.name] ?? 0;
    const entry = {
      name: f.name,
      bits: f.bits,
      lsb: f.lsb,
      width: f.width,
      before: bVal,
      after: aVal,
    };
    if (bVal !== aVal) changed.push(entry);
    else unchanged.push(entry);
  }
  return {
    register: reg?.name || "REG",
    offset: reg?.offset || "",
    bitWidth: reg?.bitWidth || 32,
    beforeRaw: String(beforeRaw),
    afterRaw: String(afterRaw),
    changedCount: changed.length,
    changed,
    unchanged,
  };
}

const RUST_KEYWORDS = new Set(("abstract as async await become box break const continue crate do dyn else enum extern false final fn for gen if impl in let loop macro match mod move mut override priv pub ref return self static struct super trait true try type typeof union unsafe unsized use virtual where while yield").split(" "));

function rustSnake(s) {
  const base = (s || "field")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const safe = /^\d/.test(base) ? `f_${base}` : (base || "field");
  return RUST_KEYWORDS.has(safe) ? `r_${safe}` : safe;
}

function rustPascal(s) {
  const parts = (s || "Register").replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  let out = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join("");
  if (!out) out = "Register";
  if (/^\d/.test(out) || out === "Self") out = "Reg" + out;
  return out;
}

/**
 * Generate a zero-dependency `#![no_std]` Rust embedded register module (.rs) with typed bitfield structs.
 */
export function exportRustModule(index, selectedRegisters = null) {
  const regs = (selectedRegisters && selectedRegisters.length ? selectedRegisters : index?.registers || []).slice(0, 120);
  const modName = rustSnake((index?.meta?.title || "datasheet").slice(0, 32));
  const lines = [
    `//! Auto-generated by SiliconLens v0.6.0 (100% local, zero-upload)`,
    `//! Source: ${oneLine(index?.meta?.title || "Datasheet")} (${index?.meta?.totalPages || 0} pages)`,
    `#![no_std]`,
    `#![allow(dead_code, non_camel_case_types)]`,
    ``,
    `pub mod ${modName} {`,
  ];

  const usedStructs = new Set();
  for (const r of regs) {
    const rawName = r.peripheral ? `${r.peripheral}_${r.name}` : r.name;
    const structName = uniqueIdentifier(rustPascal(rawName), usedStructs);

    const w = r.bitWidth || 32;
    const ty = w <= 8 ? "u8" : w <= 16 ? "u16" : "u32";
    const offset = r.offset && /^0x[0-9a-f]+$/i.test(r.offset) ? r.offset : "0x0";
    const resetVal = r.reset && /^0x[0-9a-f]+$/i.test(r.reset) ? r.reset : "0x0";
    const desc = oneLine(r.description).trim();

    lines.push(`    /// ${oneLine(rawName)} (${w}-bit, offset \`${offset}\`, reset \`${resetVal}\`) [Datasheet p.${r.page}]${desc ? " — " + desc : ""}`);
    lines.push(`    #[derive(Copy, Clone, Debug, Default, Eq, PartialEq)]`);
    lines.push(`    pub struct ${structName}(pub ${ty});`);
    lines.push(``);
    lines.push(`    impl ${structName} {`);
    lines.push(`        pub const OFFSET: u32 = ${offset};`);
    lines.push(`        pub const RESET: ${ty} = ${resetVal};`);
    lines.push(``);
    lines.push(`        #[inline]`);
    lines.push(`        pub const fn from_bits(bits: ${ty}) -> Self { Self(bits) }`);
    lines.push(``);
    lines.push(`        #[inline]`);
    lines.push(`        pub const fn into_bits(self) -> ${ty} { self.0 }`);

    const usedMethods = new Set(["from_bits", "into_bits"]);
    for (const f of r.fields || []) {
      const fnName = uniqueIdentifier(rustSnake(f.name), usedMethods, name => [name, `with_${name}`]);
      const maskExpr = f.maskHex || `0x${((1n << BigInt(f.width || 1)) - 1n).toString(16)}`;
      lines.push(``);
      lines.push(`        /// Field \`${oneLine(f.name)}\` [${f.bits}] (${f.access || "RW"}, reset=${f.reset || "-"})`);
      lines.push(`        #[inline]`);
      lines.push(`        pub const fn ${fnName}(self) -> ${ty} {`);
      lines.push(`            (self.0 >> ${f.lsb}) & (${maskExpr} as ${ty})`);
      lines.push(`        }`);
      lines.push(``);
      lines.push(`        #[inline]`);
      lines.push(`        pub const fn with_${fnName}(self, val: ${ty}) -> Self {`);
      lines.push(`            let mask: ${ty} = (${maskExpr} as ${ty}) << ${f.lsb};`);
      lines.push(`            Self((self.0 & !mask) | (((val & (${maskExpr} as ${ty})) << ${f.lsb}) & mask))`);
      lines.push(`        }`);
    }
    lines.push(`    }`);
    lines.push(``);
  }

  lines.push(`}`);
  return lines.join("\n") + "\n";
}

/**
 * Generate a ready-to-compile C register header with width-aware macros & field builders.
 */
export function exportCHeader(index, selectedRegisters = null) {
  const chipGuard = cIdent(index?.meta?.title || "DATASHEET").slice(0, 32) + "_REGS_H";
  const regs = (selectedRegisters && selectedRegisters.length ? selectedRegisters : index?.registers || []).slice(0, 120);

  const lines = [
    `/* Auto-generated by SiliconLens v0.6.0 (100% local, zero-upload) */`,
    `/* Source: ${cComment(index?.meta?.title || "Datasheet")} (${index?.meta?.totalPages || 0} pages) */`,
    `#ifndef ${chipGuard}`,
    `#define ${chipGuard}`,
    ``,
    `#include <stdint.h>`,
    ``,
    `#define SL_FIELD_PREP(mask, pos, val)  (((uint32_t)(val) & (uint32_t)(mask)) << (pos))`,
    `#define SL_FIELD_GET(mask, pos, reg)   (((uint32_t)(reg) >> (pos)) & (uint32_t)(mask))`,
    ``,
  ];

  const usedMacros = new Set([chipGuard, "SL_FIELD_PREP", "SL_FIELD_GET"]);
  for (const r of regs) {
    const rawPrefix = r.peripheral ? `${cIdent(r.peripheral)}_${cIdent(r.name)}` : cIdent(r.name);
    const prefix = uniqueIdentifier(rawPrefix, usedMacros, name => [`${name}_OFFSET`, `${name}_RESET`]);
    const offset = r.offset ? `${r.offset}u` : "0x0u /* verify offset */";
    const desc = cComment(r.description);
    const wTag = `${r.bitWidth || 32}-bit`;
    const rstTag = r.reset ? ` reset=${r.reset}` : "";
    lines.push(`/* ${prefix} (${wTag}${rstTag})${desc ? " - " + desc : ""} [Datasheet p.${r.page}] */`);
    lines.push(`#define ${prefix}_OFFSET    (${offset})`);
    if (r.reset && /^0x[0-9a-f]+$/i.test(r.reset)) {
      lines.push(`#define ${prefix}_RESET     (${r.reset}u)`);
    }
    for (const f of r.fields || []) {
      const fName = uniqueIdentifier(`${prefix}_${cIdent(f.name)}`, usedMacros, name => [name, `${name}_POS`, `${name}_MASK`, `${name}_BITS`]);
      lines.push(`#define ${fName}_POS   (${f.lsb}u)`);
      lines.push(`#define ${fName}_MASK  (${f.maskHex}u)`);
      lines.push(`#define ${fName}_BITS  ((${f.maskHex}u) << ${f.lsb}u) /* [${f.bits}] ${f.access || ""} ${f.reset || ""} */`);
      lines.push(`#define ${fName}(v)    SL_FIELD_PREP(${fName}_MASK, ${fName}_POS, (v))`);
    }
    lines.push(``);
  }

  lines.push(`#endif /* ${chipGuard} */`);
  return lines.join("\n");
}

const KICAD_TYPES = new Set("power_in power_out input output bidirectional passive no_connect tri_state open_collector open_emitter unspecified".split(" "));

function inferKiCadElectricalType(pin) {
  const name = (pin.name || "").trim();
  const type = (pin.type || "").trim().toLowerCase();
  if (KICAD_TYPES.has(type) && type !== "input" && type !== "output") return type;
  if (/^n\.?c\.?$/i.test(name) || /\b(?:nc|no connect)\b/.test(type)) return "no_connect";
  if (/^power[- ]+out(?:put)?$/.test(type)) return "power_out";
  if (/^(?:VDD|VCC|GND|VSS|IOVDD|DVDD|AVDD|VREG|VBAT|VS|VLOGIC|POWER)[A-Z0-9_]*(?:\s+I\/O)?$/i.test(name) || /^(?:p|power(?: supply)?|ground|pwr)$/.test(type)) return "power_in";
  if (/\b(?:i\/o|io|input\s*\/\s*output|bidirectional|gpio)\b/.test(type) || /^SDA(?:\/|$)/i.test(name)) return "bidirectional";
  if (/^tri[- ]state$/.test(type)) return "tri_state";
  if (/\bopen[- ]emitter\b/.test(type)) return "open_emitter";
  if (/\bopen[- ](?:drain|collector)\b/.test(type)
    || (/\boutput\b/.test(type) && /\bopen[- ](?:drain|collector)\b/i.test(pin.functions || ""))) return "open_collector";
  if (/^(?:o|ao)$|\b(?:output|out)\b/.test(type)) return "output";
  if (/^(?:i|ai)$|\b(?:input|in)\b/.test(type)) return "input";
  return "passive";
}

/**
 * Generate KiCad / Altium / Excel compatible Pinout CSV for schematic symbol creation.
 */
export function exportKiCadPinCSV(index, selectedPins = null) {
  const pins = selectedPins && selectedPins.length ? selectedPins : index?.pins || [];
  const lines = [
    "Pin,Name,Vendor_Type,KiCad_Electrical_Type,Peripherals,Notes,Datasheet_Page",
  ];
  for (const p of pins) {
    lines.push([
      p.pinNo !== null && p.pinNo !== undefined ? p.pinNo : "",
      p.name,
      p.type || "",
      inferKiCadElectricalType(p),
      (p.tags || []).join(";"),
      p.functions || "",
      `p.${p.page}`,
    ].map(csvEscape).join(","));
  }
  return lines.join("\n");
}

function kicadEsc(s) {
  return String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\x00-\x1F]+/g, " ").trim();
}

function snapGrid(mm) {
  return Math.round(mm / 2.54) * 2.54;
}

function fmtMm(mm) {
  return Number(mm.toFixed(2));
}

/**
 * Generate a ready-to-import KiCad 7/8 Schematic Symbol Library (.kicad_sym) on a strict 2.54mm (100mil) grid.
 * Automatically places power/inputs on left and outputs/bidirectional/passive on right.
 */
export function exportKiCadSymbol(index, selectedPins = null) {
  const rawPins = selectedPins && selectedPins.length ? selectedPins : index?.pins || [];
  const symName = cIdent(index?.meta?.title || "IC_PART").slice(0, 32) || "IC_PART";

  const leftPins = [];
  const rightPins = [];
  const seenNum = new Set();

  for (const p of rawPins) {
    // Only physical pin numbers can map to a footprint. Keep the first row for a pad.
    const numStr = String(p.pinNo ?? "").trim();
    if (!numStr || seenNum.has(numStr)) continue;
    if (seenNum.size === 128) break;
    seenNum.add(numStr);
    const etype = inferKiCadElectricalType(p);

    const item = { num: numStr, name: (p.name || `P${numStr}`).slice(0, 24), etype };
    if (etype === "power_in" || etype === "input") {
      leftPins.push(item);
    } else {
      rightPins.push(item);
    }
  }

  // Balance sides if one side is empty
  if (leftPins.length === 0 && rightPins.length > 1) {
    const half = Math.ceil(rightPins.length / 2);
    leftPins.push(...rightPins.splice(0, half));
  } else if (rightPins.length === 0 && leftPins.length > 1) {
    const half = Math.floor(leftPins.length / 2);
    rightPins.push(...leftPins.splice(leftPins.length - half));
  }

  // Group power rails cleanly (VDD/VS at top of left, GND/VSS at bottom of left)
  leftPins.sort((a, b) => {
    const rank = (x) => (/^(?:VDD|VCC|VS|IOVDD|DVDD|AVDD|VREG|VBAT)/i.test(x.name) ? 0 : (/^(?:GND|VSS)/i.test(x.name) ? 2 : 1));
    return rank(a) - rank(b);
  });

  const rows = Math.max(leftPins.length, rightPins.length, 2);
  const pitch = 2.54;
  const pinLen = 2.54;
  const halfH = snapGrid(((rows + 1) * pitch) / 2);
  const maxNameLen = Math.max(6, ...[...leftPins, ...rightPins].map(p => p.name.length));
  const halfW = snapGrid(Math.max(10.16, Math.min(22.86, maxNameLen * 1.15 + 5.08)));

  const lines = [
    `(kicad_symbol_lib (version 20220914) (generator siliconlens)`,
    `  (symbol "${kicadEsc(symName)}" (in_bom yes) (on_board yes)`,
    `    (property "Reference" "U" (at ${fmtMm(-halfW)} ${fmtMm(halfH + 2.54)} 0) (effects (font (size 1.27 1.27)) (justify left)))`,
    `    (property "Value" "${kicadEsc(symName)}" (at ${fmtMm(halfW)} ${fmtMm(halfH + 2.54)} 0) (effects (font (size 1.27 1.27)) (justify right)))`,
    `    (property "Footprint" "" (at 0 ${fmtMm(-halfH - 2.54)} 0) (effects (font (size 1.27 1.27)) hide))`,
    `    (property "Datasheet" "${kicadEsc(index?.meta?.fileName || "")}" (at 0 ${fmtMm(-halfH - 5.08)} 0) (effects (font (size 1.27 1.27)) hide))`,
    `    (property "Description" "Generated locally by SiliconLens (${seenNum.size} pins)" (at 0 ${fmtMm(-halfH - 7.62)} 0) (effects (font (size 1.27 1.27)) hide))`,
    `    (symbol "${kicadEsc(symName)}_0_1"`,
    `      (rectangle (start ${fmtMm(-halfW)} ${fmtMm(halfH)}) (end ${fmtMm(halfW)} ${fmtMm(-halfH)})`,
    `        (stroke (width 0.254) (type default))`,
    `        (fill (type background))`,
    `      )`,
    `    )`,
    `    (symbol "${kicadEsc(symName)}_1_1"`,
  ];

  const startY = snapGrid(halfH - pitch);
  leftPins.forEach((p, idx) => {
    const y = fmtMm(startY - idx * pitch);
    const x = fmtMm(-halfW - pinLen);
    lines.push(
      `      (pin ${p.etype} line (at ${x} ${y} 0) (length ${pinLen})`,
      `        (name "${kicadEsc(p.name)}" (effects (font (size 1.27 1.27))))`,
      `        (number "${kicadEsc(p.num)}" (effects (font (size 1.27 1.27))))`,
      `      )`
    );
  });

  rightPins.forEach((p, idx) => {
    const y = fmtMm(startY - idx * pitch);
    const x = fmtMm(halfW + pinLen);
    lines.push(
      `      (pin ${p.etype} line (at ${x} ${y} 180) (length ${pinLen})`,
      `        (name "${kicadEsc(p.name)}" (effects (font (size 1.27 1.27))))`,
      `        (number "${kicadEsc(p.num)}" (effects (font (size 1.27 1.27))))`,
      `      )`
    );
  });

  lines.push(`    )`, `  )`, `)`);
  return lines.join("\n") + "\n";
}

function xmlEsc(s) {
  return String(s ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function svdAccess(acc) {
  const a = (acc || "").toUpperCase();
  if (a === "RO" || a === "R") return "read-only";
  if (a === "WO" || a === "W") return "write-only";
  return "read-write";
}

function svdRegisterSize(reg) {
  let bits = reg.bitWidth ?? 32;
  if (!Number.isInteger(bits) || bits < 1 || bits > 64) throw new RangeError(`Invalid register size for ${reg.name}`);
  for (const f of reg.fields || []) {
    if (!Number.isInteger(f.lsb) || !Number.isInteger(f.width) || f.lsb < 0 || f.width < 1 || f.lsb + f.width > 64) {
      throw new RangeError(`Invalid bit range for ${reg.name}.${f.name}`);
    }
    bits = Math.max(bits, f.lsb + f.width);
  }
  return [8, 16, 32, 64].find(width => width >= bits);
}

function svdHex(value, label) {
  if (!value) return "0x0";
  if (!/^0x[0-9a-f]{1,16}$/i.test(value)) throw new RangeError(`Invalid ${label}: ${value}`);
  return value.toLowerCase();
}

export function parseFieldEnumerations(field) {
  const description = field.description || "";
  const markers = [...description.matchAll(/(?:^|[\s;,—–])(0x[\da-f]+|0b[01]+|\d+)\s*=\s*(?=\S)/gi)];
  const values = new Map();
  const max = 1n << BigInt(field.width);
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    const value = BigInt(marker[1]);
    const label = description.slice(marker.index + marker[0].length, markers[i + 1]?.index)
      .replace(/[\s;,—–]+$/g, "");
    if (value < max && label && !values.has(value)) values.set(value, label);
  }
  return values;
}

/**
 * Generate standard ARM CMSIS-SVD XML (.svd) for Cortex-Debug, svd2rust, and embedded IDEs.
 */
export function exportCMSIS_SVD(index, selectedRegisters = null) {
  const regs = (selectedRegisters && selectedRegisters.length ? selectedRegisters : index?.registers || []).slice(0, 200);
  const devName = cIdent(index?.meta?.title || "DEVICE").slice(0, 32) || "DEVICE";
  const defaultWidth = regs.length ? svdRegisterSize(regs[0]) : 32;

  // Group registers by peripheral name
  const periphGroups = new Map();
  for (const r of regs) {
    const pName = cIdent(r.peripheral || devName) || "DEVICE";
    if (!periphGroups.has(pName)) periphGroups.set(pName, []);
    periphGroups.get(pName).push(r);
  }

  const lines = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<device schemaVersion="1.3">`,
    `  <vendor>SiliconLens-Extracted</vendor>`,
    `  <name>${xmlEsc(devName)}</name>`,
    `  <version>0.6.0</version>`,
    `  <description>${xmlEsc(`Locally extracted from ${index?.meta?.title || "Datasheet"} (${index?.meta?.totalPages || 0} pages)`)}</description>`,
    `  <addressUnitBits>8</addressUnitBits>`,
    `  <width>${defaultWidth}</width>`,
    `  <size>${defaultWidth}</size>`,
    `  <resetValue>0x00000000</resetValue>`,
    `  <resetMask>0x${((1n << BigInt(defaultWidth)) - 1n).toString(16)}</resetMask>`,
    `  <peripherals>`,
  ];

  for (const [pName, pRegs] of periphGroups.entries()) {
    lines.push(
      `    <peripheral>`,
      `      <name>${xmlEsc(pName)}</name>`,
      `      <description>${xmlEsc(`${pName} register block`)}</description>`,
      `      <baseAddress>0x00000000</baseAddress>`,
      `      <registers>`
    );
    const usedRegNames = new Set();
    for (const r of pRegs) {
      const rName = uniqueIdentifier(cIdent(r.name), usedRegNames);
      const off = svdHex(r.offset, `${rName} address offset`);
      const rst = svdHex(r.reset, `${rName} reset value`);
      const size = svdRegisterSize(r);
      lines.push(
        `        <register>`,
        `          <name>${xmlEsc(rName)}</name>`,
        `          <description>${xmlEsc(`${r.description || rName} (Datasheet p.${r.page})`)}</description>`,
        `          <addressOffset>${xmlEsc(off)}</addressOffset>`,
        `          <size>${size}</size>`,
        `          <access>${svdAccess(r.access)}</access>`,
        `          <resetValue>${xmlEsc(rst)}</resetValue>`,
        `          <resetMask>0x${((1n << BigInt(size)) - 1n).toString(16)}</resetMask>`
      );
      if (r.fields?.length) {
        lines.push(`          <fields>`);
        const usedFields = new Set();
        for (const f of r.fields) {
          const fName = uniqueIdentifier(cIdent(f.name), usedFields);
          lines.push(
            `            <field>`,
            `              <name>${xmlEsc(fName)}</name>`,
            `              <description>${xmlEsc(f.description || fName)}</description>`,
            `              <bitOffset>${f.lsb}</bitOffset>`,
            `              <bitWidth>${f.width}</bitWidth>`,
            `              <access>${svdAccess(f.access)}</access>`
          );
          const values = parseFieldEnumerations(f);
          if (values.size) {
            lines.push(`              <enumeratedValues>`);
            for (const [value, label] of values) {
              lines.push(
                `                <enumeratedValue>`,
                `                  <name>VALUE_${value}</name>`,
                `                  <description>${xmlEsc(label)}</description>`,
                `                  <value>${value}</value>`,
                `                </enumeratedValue>`
              );
            }
            lines.push(`              </enumeratedValues>`);
          }
          lines.push(`            </field>`);
        }
        lines.push(`          </fields>`);
      }
      lines.push(`        </register>`);
    }
    lines.push(`      </registers>`, `    </peripheral>`);
  }

  lines.push(`  </peripherals>`, `</device>`);
  return lines.join("\n") + "\n";
}

/**
 * Generate clean Markdown tables for Obsidian / GitHub / Cursor / Claude Code.
 */
export function exportPinoutMarkdown(index, selectedPins = null) {
  const pins = selectedPins && selectedPins.length ? selectedPins : index?.pins || [];
  const lines = [
    `# ${index?.meta?.title || "Datasheet"} — Pinout & Mux Reference`,
    ``,
    `> Extracted locally by SiliconLens (${pins.length} pins, ${index?.meta?.totalPages || 0} pages).`,
    ``,
    `| Pin | Name | Type | KiCad Type | Peripherals | Functions / Notes | Page |`,
    `|---:|---|---|---|---|---|---:|`,
  ];
  for (const p of pins) {
    const no = p.pinNo !== null && p.pinNo !== undefined ? p.pinNo : "-";
    const esc = (v) => String(v || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(`| ${no} | \`${esc(p.name)}\` | ${esc(p.type)} | ${inferKiCadElectricalType(p)} | ${esc((p.tags || []).join(", "))} | ${esc(p.functions)} | p.${p.page} |`);
  }
  return lines.join("\n");
}

export function exportRegistersMarkdown(index, selectedRegisters = null) {
  const regs = (selectedRegisters && selectedRegisters.length ? selectedRegisters : index?.registers || []).slice(0, 150);
  const lines = [
    `# ${index?.meta?.title || "Datasheet"} — Register Map`,
    ``,
    `| Peripheral | Register | Offset | Width | Bitfields | Description | Page |`,
    `|---|---|---|---:|---:|---|---:|`,
  ];
  for (const r of regs) {
    const esc = (v) => String(v || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(`| ${esc(r.peripheral || "-")} | \`${esc(r.name)}\` | \`${esc(r.offset || "-")}\` | ${r.bitWidth || 32}b | ${(r.fields || []).length} | ${esc(r.description)} | p.${r.page} |`);
  }
  return lines.join("\n");
}

/**
 * Build a compact, token-efficient engineering context bundle for Cursor / Claude / BYOK LLM.
 */
export function exportLLMContext(index, question, hits = []) {
  const q = (question || "").trim();
  const qLow = q.toLowerCase();
  const matchedRegs = (index?.registers || [])
    .filter((r) => !qLow || `${r.peripheral} ${r.name} ${r.offset} ${r.description}`.toLowerCase().includes(qLow))
    .slice(0, 10);
  const matchedPins = (index?.pins || [])
    .filter((p) => !qLow || `${p.name} ${p.functions} ${(p.tags || []).join(" ")}`.toLowerCase().includes(qLow))
    .slice(0, 12);
  const topSpecs = (index?.specs || []).slice(0, 8);

  const parts = [
    `# Hardware Context: ${index?.meta?.title || "Datasheet"} (${index?.meta?.totalPages || 0} pages)`,
    q ? `## Target Question\n${q}` : "",
  ];

  if (matchedRegs.length) {
    parts.push("## Matched Registers");
    for (const r of matchedRegs) {
      const fStr = (r.fields || [])
        .slice(0, 10)
        .map((f) => `[${f.bits}] ${f.name}(${f.access || "?"} rst=${f.reset || "?"})`)
        .join("; ");
      parts.push(`- ${r.peripheral ? r.peripheral + ":" : ""}${r.name} @ ${r.offset || "?"} (${r.bitWidth || 32}-bit, p.${r.page}): ${r.description}${fStr ? " | Fields: " + fStr : ""}`);
    }
  }

  if (matchedPins.length) {
    parts.push("## Matched Pins");
    for (const p of matchedPins) {
      parts.push(`- Pin ${p.pinNo ?? "-"} ${p.name} (${p.type}, p.${p.page}): ${p.functions}`);
    }
  }

  if (hits.length) {
    parts.push("## Exact Datasheet Excerpts");
    for (const h of hits.slice(0, 5)) {
      parts.push(`- [p.${h.page}] ${h.snippet}`);
    }
  }

  if (topSpecs.length) {
    parts.push("## Electrical Limits Snapshot");
    for (const s of topSpecs) {
      parts.push(`- ${s.parameter}: ${s.value} (p.${s.page})`);
    }
  }

  parts.push("Answer strictly using the datasheet facts above and cite exact page numbers (p.X). If a value is missing, say so explicitly.");
  return parts.filter(Boolean).join("\n\n");
}

/**
 * BYOK (Bring Your Own Key) direct browser call — supports OpenAI-compatible & Ollama endpoints.
 */
export async function askBYOK({ baseUrl, apiKey, model, contextText, question }) {
  const endpoint = (baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "") + "/chat/completions";
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const resp = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: model || "gpt-4o-mini",
      temperature: 0.1,
      messages: [
        {
          role: "system",
          content: "You are an embedded hardware verification assistant. Cite exact datasheet page numbers (p.X) and hex register offsets. Never invent bitfields not present in the provided context.",
        },
        {
          role: "user",
          content: `${contextText}\n\nQuestion: ${question}`,
        },
      ],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`BYOK HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }
  const data = await resp.json();
  return data?.choices?.[0]?.message?.content || "";
}
