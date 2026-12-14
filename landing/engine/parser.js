// SiliconLens v0.6.1 — Multi-vendor pure client-side semiconductor datasheet parser
// Verified on real official PDFs from 10 vendors: TI, Bosch, Espressif, Raspberry Pi, Analog Devices, Microchip, NXP, InvenSense, Nordic, Maxim.

const PERIPH_TAGS = [
  ["SPI", /\b(?:SPI\d*|QSPI|SPICLK|SPID|SPIQ|SPICS|MOSI|MISO|SCK|SDO|SDI|CSB|CSn?)\b/i],
  ["I2C", /\b(?:I2C\d*|I²C|SDA|SCL|SDI|SCK)\b/i],
  ["UART", /\b(?:UART\d*|U\d+(?:TXD|RXD)|TXD|RXD|CTS|RTS)\b/i],
  ["PWM", /\b(?:PWM\d*|TIM\d*_CH\d*)\b/i],
  ["ADC", /\b(?:ADC\d*|AIN\d*|DAC\d*|IN\+|IN-|IN–|VBUS|SHUNT)\b/i],
  ["USB", /\b(?:USB|VBUS|D\+|D-|DP|DM)\b/i],
  ["SWD/JTAG", /\b(?:SWD|SWCLK|SWDIO|JTAG|MTMS|MTDI|MTCK|MTDO|TCK|TMS|TDI|TDO)\b/i],
  ["CAN", /\b(?:CAN\d*|TWAI)\b/i],
  ["CLK", /\b(?:CLK|CLOCK|XTAL|OSC|GPIN|GPOUT)\b/i],
  ["PIO/SIO", /\b(?:PIO\d*|SIO)\b/i],
  ["ALERT/INT", /\b(?:ALERT|IRQ|INT\d*|DRDY|NIRQ)\b/i],
  ["POWER", /\b(?:VDD|VCC|GND|VSS|IOVDD|DVDD|AVDD|VREG|VBAT|VS\b|PWR|POWER|VDDIO)\b/i],
];

const HEADER_NOISE_RE = /^(?:Espressif Systems|Submit Documentation Feedback|RP2040 Datasheet|Bosch Sensortec|Copyright ©|Product Folder Links:|Page \d+|List of (?:Tables|Figures)|Contents)$/i;

/**
 * Reconstruct visual text rows from PDF.js getTextContent().items using (x, y) coordinates.
 */
export function reconstructPageLines(items) {
  const buckets = new Map();
  for (const it of items || []) {
    const raw = (it.str || "").replace(/\s+/g, " ").trim();
    if (!raw) continue;
    const x = it.transform ? it.transform[4] : 0;
    const y = it.transform ? it.transform[5] : 0;
    const w = it.width || raw.length * 4;
    const yKey = Math.round(y / 2.2) * 2.2;
    if (!buckets.has(yKey)) buckets.set(yKey, []);
    buckets.get(yKey).push({ x, w, s: raw });
  }

  const rows = [];
  const sortedY = [...buckets.keys()].sort((a, b) => b - a);
  for (const y of sortedY) {
    const segs = buckets.get(y).sort((a, b) => a.x - b.x);
    const cells = [];
    let cur = null;
    for (const seg of segs) {
      if (!cur) {
        cur = { x: seg.x, end: seg.x + seg.w, s: seg.s };
      } else {
        const gap = seg.x - cur.end;
        if (gap < 7.5) {
          const joiner = gap > 1.8 && !cur.s.endsWith("-") ? " " : "";
          cur.s += joiner + seg.s;
          cur.end = Math.max(cur.end, seg.x + seg.w);
        } else {
          cells.push(cur.s.trim());
          cur = { x: seg.x, end: seg.x + seg.w, s: seg.s };
        }
      }
    }
    if (cur) cells.push(cur.s.trim());
    const cleanCells = cells.filter(Boolean);
    if (!cleanCells.length) continue;
    rows.push({ y, cells: cleanCells, line: cleanCells.join(" | ") });
  }

  // Keep original glyph positions only for tables whose column boundaries matter.
  for (let i = 0; i < rows.length; i++) {
    const { cells, y } = rows[i];
    const numberFirst = cells.length === 3 && /^pin(?:\s+(?:no\.?|number))?$/i.test(cells[0]) && /^(?:name|mnemonic)$/i.test(cells[1]) && /^(?:description|function)$/i.test(cells[2]);
    const splitHeader = cells.length >= 3 && /^name$/i.test(cells[0]) && /^(?:I\/O|TYPE) \| DESCRIPTION$/i.test(rows[i - 1]?.line || "");
    const variants = cells.length >= 5 && /^name$/i.test(cells[0]) && /^(?:TYPE|I\/O) \| DESCRIPTION$/i.test(cells.slice(-2).join(" | ")) && cells.slice(1, -2).every(c => /^[A-Z]{2,}\d[A-Z0-9+-]*$/.test(c));
    if (numberFirst || splitHeader || variants) {
      rows[i].pinTable = {
        numberFirst,
        columns: numberFirst ? [] : cells.slice(1, variants ? -2 : undefined),
        glyphs: items.filter(it => it.str?.trim() && it.transform && it.transform[5] <= y + 1.1)
          .map(it => ({ x: it.transform[4], y: it.transform[5], w: it.width, s: it.str.trim() })),
      };
    }
  }
  return rows;
}

function pinNumbers(text) {
  if (!text || !/^\d{1,3}(?:\s*[-–—−]\s*\d{1,3})?(?:\s*,\s*\d{1,3}(?:\s*[-–—−]\s*\d{1,3})?)*$/.test(text)) return [];
  return text.split(",").flatMap(part => {
    const [first, last = first] = part.split(/[-–—−]/).map(Number);
    return first > 0 && last >= first && last <= 256
      ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [];
  });
}

function pinTypeFromFunction(name, functions) {
  if (/^(?:N\.?C\.?|RESERVED)$/i.test(name) || /^no(?:t internally)? connect/i.test(functions)) return "NC";
  if (/^(?:ground\b|(?:digital interface )?supply voltage\b|(?:DC|backup) power[- ]|power supply\b)/i.test(functions)) return "Power";
  if (/\b(?:input\s*(?:\/|and)\s*output|bidirectional)\b/i.test(functions)) return "I/O";
  if (/\boutput\b/i.test(functions)) return "Output";
  if (/\binput\b/i.test(functions)) return "Input";
  return "";
}

function pinTableRows(rows, headerIndex, title, fileName, page) {
  const header = rows[headerIndex];
  const { numberFirst, columns, glyphs } = header.pinTable;
  const labels = columns.map(c => new RegExp(`(?:^|[^a-z0-9])${c.replace(/[^a-z0-9]/gi, "\\$&")}(?![a-z0-9])`, "i"));
  const fileColumn = labels.findIndex(re => re.test(fileName));
  const column = fileColumn >= 0 ? fileColumn : Math.max(0, labels.findLastIndex(re => re.test(title)));
  const headerGlyphs = glyphs.filter(g => Math.abs(g.y - header.y) <= 1.1).sort((a, b) => a.x - b.x);
  const [firstHeader, secondHeader] = headerGlyphs;
  if (!secondHeader) return [];

  const anchors = [];
  for (const row of rows.slice(headerIndex + 1)) {
    if (/^(?:Copyright\b|Product Folder Links:|analog\.com\b)/i.test(row.line)) break;
    const { cells, y } = row;
    if (numberFirst ? cells.length < 2 || !pinNumbers(cells[0]).length
      : cells.length < columns.length + 1 || !cells.slice(1, columns.length + 1).every(c => /^[-–—]+$/.test(c) || pinNumbers(c).length)) continue;
    const first = glyphs.find(g => Math.abs(g.y - y) <= 1.1 && g.s === cells[0]);
    if (!first || Math.abs(first.x - firstHeader.x) > 18) continue;
    anchors.push({ y, numbers: pinNumbers(cells[numberFirst ? 0 : column + 1]) });
  }
  if (anchors.length < 2) return [];

  const lastY = anchors.at(-1).y - 8;
  const body = glyphs.filter(g => g.y < header.y - 2 && g.y >= lastY);
  // Table prose is left-aligned. Its repeated x position separates it from the
  // centered headings and pin/type labels, even when visual text cells merge.
  const minDescriptionX = (numberFirst ? secondHeader : headerGlyphs[columns.length]).x + 20;
  const starts = new Map();
  for (const g of body) {
    if (g.x > minDescriptionX && /[a-z]{2}/i.test(g.s)) {
      const x = Math.round(g.x * 2) / 2;
      starts.set(x, (starts.get(x) || 0) + 1);
    }
  }
  const descriptionX = [...starts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  if (descriptionX === undefined) return [];

  const descriptionLines = body.filter(g => Math.abs(g.x - descriptionX) < 0.8).map(g => g.y).sort((a, b) => b - a);
  const boundaries = [header.y - 2];
  for (let i = 1; i < anchors.length; i++) {
    const top = anchors[i - 1].y + 1.1;
    const bottom = anchors[i].y - 1.1;
    const between = descriptionLines.filter(y => y <= top && y >= bottom);
    let boundary = (top + bottom) / 2;
    let widest = 0;
    for (let j = 1; j < between.length; j++) {
      const gap = between[j - 1] - between[j];
      if (gap > widest) {
        widest = gap;
        boundary = (between[j - 1] + between[j]) / 2;
      }
    }
    boundaries.push(boundary);
  }
  boundaries.push(lastY);

  const nameMin = numberFirst ? secondHeader.x - 10 : firstHeader.x - 10;
  const nameMax = numberFirst ? descriptionX - 1 : secondHeader.x - 12;
  return anchors.flatMap(({ y, numbers }, i) => {
    if (!numbers.length) return [];
    const name = body.filter(g => g.x >= nameMin && g.x < nameMax && Math.abs(g.y - y) <= 3)
      .sort((a, b) => a.x - b.x).map(g => g.s).join("").replace(/[–−]/g, "-");
    if (!name) return [];
    const band = body.filter(g => g.y <= boundaries[i] && g.y >= boundaries[i + 1]);
    const functions = descriptionLines.filter(lineY => lineY <= boundaries[i] && lineY >= boundaries[i + 1])
      .map(lineY => band.filter(g => g.x >= descriptionX - 1 && Math.abs(g.y - lineY) < 3.2)
        .sort((a, b) => a.x - b.x).map((g, j, line) => {
          const prev = line[j - 1];
          return prev && g.x - prev.x - prev.w > 1.8 ? ` ${g.s}` : g.s;
        }).join("")).join(" ").slice(0, 180);
    const typeMin = numberFirst ? descriptionX : headerGlyphs[columns.length].x + 24;
    const type = band.filter(g => g.x >= typeMin && g.x < descriptionX - 1)
      .sort((a, b) => b.y - a.y || a.x - b.x).map(g => g.s).filter(s => !/^[-–—]+$/.test(s)).join(" ")
      || pinTypeFromFunction(name, functions);
    const tags = detectTags(`${name} ${type} ${functions}`);
    return numbers.map(pinNo => ({ pinNo, name, type, functions, tags, page }));
  });
}

function detectTags(text) {
  const tags = [];
  for (const [name, re] of PERIPH_TAGS) {
    if (re.test(text)) tags.push(name);
  }
  return tags;
}

/**
 * Parse hex address from formats: "0x13c", "0xF4", "00h", "0Fh", "0x00".
 */
export function parseHexAddr(str) {
  const s = (str || "").trim();
  const m = s.length >= 3 && s.length <= 10 && s.match(/^(?:0x([0-9a-f]{1,8})|([0-9a-f]{2,8})h)$/i);
  return m ? "0x" + (m[1] || m[2]).toLowerCase() : "";
}

/**
 * Parse bit ranges from multi-vendor formats:
 * "31:24", "23", "Bits 9–11", "Bit 15", "Bits 0-2", "Bit 7, 6, 5", "Bit 1, 0", "[11:9]".
 */
export function parseBitRange(bitStr) {
  const raw = (bitStr || "").trim();
  if (!raw) return null;

  // Format: "Bit 7, 6, 5" or "Bits 2, 1, 0" (Bosch style)
  const mList = raw.match(/^(?:Bits?\s+)?(\d{1,2}(?:\s*,\s*\d{1,2})+)$/i);
  if (mList) {
    const nums = mList[1].split(",").map((x) => Number(x.trim())).filter((n) => !Number.isNaN(n) && n <= 63);
    if (nums.length >= 2) {
      const msb = Math.max(...nums);
      const lsb = Math.min(...nums);
      const width = msb - lsb + 1;
      const mask = width >= 32 ? 0xffffffff : (2 ** width - 1);
      return { bitsLabel: `${msb}:${lsb}`, msb, lsb, width, maskHex: "0x" + mask.toString(16).toUpperCase() };
    }
  }

  // Strip optional "Bit"/"Bits" prefix & brackets
  const clean = raw.replace(/^Bits?\s+/i, "").replace(/[\[\]\s]/g, "");

  // Format: "31:24", "9–11", "0-2", "11—9"
  const mRange = clean.match(/^(\d{1,2})[:\-–—](\d{1,2})$/);
  if (mRange) {
    const a = Number(mRange[1]);
    const b = Number(mRange[2]);
    if (a <= 63 && b <= 63) {
      const msb = Math.max(a, b);
      const lsb = Math.min(a, b);
      const width = msb - lsb + 1;
      const mask = width >= 32 ? 0xffffffff : (2 ** width - 1);
      return { bitsLabel: `${msb}:${lsb}`, msb, lsb, width, maskHex: "0x" + mask.toString(16).toUpperCase() };
    }
  }

  // Single bit: "23", "Bit 15"
  const mSingle = clean.match(/^(\d{1,2})$/);
  if (mSingle) {
    const bit = Number(mSingle[1]);
    if (bit <= 63) {
      return { bitsLabel: `${bit}`, msb: bit, lsb: bit, width: 1, maskHex: "0x1" };
    }
  }
  return null;
}

function sanitizeIdentifier(str) {
  return (str || "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "_$1")
    .toUpperCase();
}

function detectChipTitle(firstPages) {
  const chipRe = /\b(?:STM32[A-Z0-9]*|ESP32[-A-Z0-9]*|RP2040|RP2350|nRF\d+[A-Z0-9+]*|ATmega\d+|ATtiny\d+|MSP430[A-Z0-9]*|LPC\d+|SAM[DE]\d+|IMX\d+|GD32[A-Z0-9]*|CH32[A-Z0-9]*|TMS320[A-Z0-9]*|BME\d+|BMP\d+|BMI\d+|BNO\d+|MPU[- ]?\d+|INA\d+|ADS\d+|TPS\d+|DRV\d+|LM\d+|ADXL\d+|AD[A-Z]*\d{3,4}|MAX\d+|DS\d{4}|MCP\d+|TCA\d+|PCA\d+|ST77\d+)\b/i;
  for (const pg of firstPages.slice(0, 2)) {
    for (const row of pg.rows.slice(0, 10)) {
      const text = row.cells.join(" ").replace(/\b(\w+)(\s+\1\b)+/gi, "$1").trim();
      if (text.length >= 4 && text.length <= 76 && !HEADER_NOISE_RE.test(text) && chipRe.test(text)) {
        return text;
      }
    }
  }
  const first = (firstPages[0]?.rows?.[0]?.cells?.join(" ") || "Semiconductor Datasheet").replace(/\b(\w+)(\s+\1\b)+/gi, "$1").trim();
  return first.slice(0, 72);
}

function binaryToHex(binStr) {
  const clean = (binStr || "").replace(/\s+/g, "").replace(/b$/i, "");
  if (!/^[01]{2,32}$/.test(clean)) return "";
  const val = parseInt(clean, 2);
  const digits = Math.max(2, Math.ceil(clean.length / 4));
  return "0x" + val.toString(16).toLowerCase().padStart(digits, "0");
}

function inferBitWidth(fields, resetStr = "", explicitWidth = 0) {
  let maxBit = 0;
  for (const f of fields || []) {
    if (f.msb > maxBit) maxBit = f.msb;
  }
  if (maxBit > 15) return 32;
  if (maxBit > 7) return 16;
  if (explicitWidth === 8 || explicitWidth === 16 || explicitWidth === 32) return explicitWidth;
  const rClean = (resetStr || "").replace(/^0x/i, "").replace(/[^0-9a-fA-F]/g, "");
  if (rClean.length > 4) return 32;
  if (rClean.length > 2) return 16;
  if (rClean.length === 2) return 8;
  return maxBit > 0 ? 8 : 32;
}

function registerMapReferences(pages) {
  const pins = new Map();
  const specs = new Map();
  const pinRef = /\b([A-Z][A-Z\d_\/]+) pin\b|\b(?:supply|input|output) pin,\s+([A-Z][A-Z\d_\/]+)\b/g;
  for (const { page, rows } of pages) {
    let header = null;
    for (const { cells, line } of rows) {
      if (/\bpin\b/i.test(line) && !/\.{4,}|\bRegister \d+\b/i.test(line)) {
        for (const match of line.matchAll(pinRef)) {
          const name = match[1] || match[2];
          if (pins.has(name)) continue;
          const type = /^(?:VDD|VSS|VCC|GND|VLOGIC)/.test(name) ? "Power" : "";
          pins.set(name, { pinNo: null, name, type, functions: cells.join(" "), tags: detectTags(name), page });
        }
      }
      if (cells.length >= 2 && /^[A-Z][A-Z\d_]+$/.test(cells[0]) && /^(?:Full Scale Range|Clock Source)$/i.test(cells[1])) {
        header = cells;
      } else if (header) {
        if (!/^\d{1,2}$/.test(cells[0]) || cells.length < 2) {
          header = null;
        } else if (/\d\s*(?:°\/s|g\b|[kMG]?Hz\b)/.test(cells[1])) {
          const parameter = header.join(" / ");
          const value = `${cells[0]} = ${cells.slice(1).join(" | ")}`;
          const key = `${header[0]}:${cells[0]}`;
          const existing = specs.get(key);
          if (!existing || parameter.length > existing.parameter.length) {
            specs.set(key, { parameter, value, category: "Operating Configuration", page });
          }
        }
      }
    }
  }
  return { pins: [...pins.values()], specs: [...specs.values()] };
}

/**
 * Extract structured registers, bitfields, pinouts, electrical specs, and full-text page index.
 */
export function buildHardwareIndex(pages, metaOverride = {}) {
  const t0 = Date.now();
  const title = metaOverride.title || detectChipTitle(pages);
  const registersMap = new Map();
  const byName = new Map();
  const byOffset = new Map();
  const insertionOrder = new Map();
  const addCandidate = (lookup, key, reg) => {
    if (!lookup.has(key)) lookup.set(key, []);
    lookup.get(key).push(reg);
  };
  const pinsMap = new Map();
  const tablePins = new Map();
  const specs = [];
  const specsSeen = new Set();
  const tableSpecs = [];
  const pageTexts = [];

  let currentPeriph = "";
  let activeDetailReg = null;
  let inBitfieldTable = false;

  const upsertRegister = (entry) => {
    const normName = sanitizeIdentifier(entry.name);
    if (!normName || normName.length < 2 || normName.length > 48) return null;
    if (/^(?:OFFSET|ADDRESS|RESET|VALUE|RESERVED|REGISTER|BITS|DESCRIPTION|TYPE|TABLE|FIGURE|SECTION|PAGE|DEFAULT|NOTE|NAME|HEX|BINARY|POINTER|FUNCTION|MEMORY|GLOBAL|GENERAL|SUMMARY)$/i.test(normName)) {
      return null;
    }
    const periph = sanitizeIdentifier(entry.peripheral || "");
    const normOffset = entry.offset ? (parseHexAddr(entry.offset) || entry.offset.toLowerCase()) : "";
    const key = periph ? `${periph}:${normName}` : normName;

    let existing = registersMap.get(key);
    if (!existing) {
      existing = byName.get(normName)?.find(reg => !periph || !reg.peripheral || reg.peripheral === periph);
      for (const candidate of byOffset.get(normOffset) ?? []) {
        if (existing && insertionOrder.get(existing) < insertionOrder.get(candidate)) continue;
        if (normName.includes(candidate.name.slice(0, 5))) existing = candidate;
      }
    }
    if (!existing) {
      existing = {
        id: key,
        peripheral: periph,
        name: normName,
        offset: normOffset,
        reset: entry.reset || "",
        access: entry.access || "",
        description: entry.description || "",
        page: entry.page,
        bitWidth: entry.bitWidth || 32,
        explicitWidth: entry.bitWidth || 0,
        fields: [],
      };
      insertionOrder.set(existing, registersMap.size);
      registersMap.set(key, existing);
      addCandidate(byName, normName, existing);
      if (normOffset) addCandidate(byOffset, normOffset, existing);
    } else {
      if (periph && !existing.peripheral) existing.peripheral = periph;
      if (normOffset && !existing.offset) {
        existing.offset = normOffset;
        addCandidate(byOffset, normOffset, existing);
      }
      if (entry.reset && !existing.reset) existing.reset = entry.reset;
      if (entry.access && !existing.access) existing.access = entry.access;
      if (entry.bitWidth && !existing.explicitWidth) existing.explicitWidth = entry.bitWidth;
      if (entry.description && entry.description.length > existing.description.length) {
        existing.description = entry.description;
      }
      if (entry.isDetail) existing.page = entry.page;
    }
    return existing;
  };

  const addFieldToReg = (reg, br, rawName, desc, access = "", reset = "") => {
    if (!reg || !br) return;
    const cleanRaw = (rawName || "").trim();
    if (!cleanRaw || /^Reserved$/i.test(cleanRaw)) return;
    const noBracket = cleanRaw.replace(/\[[^\]]*\]/g, "").replace(/<[^>]*>/g, "").trim();
    const firstTok = noBracket.split(/[\s:]+/)[0];
    const fname = sanitizeIdentifier(firstTok.length >= 2 && /^[A-Za-z][A-Za-z0-9_]*$/.test(firstTok) ? firstTok : noBracket.slice(0, 28));
    if (!fname || fname === "RESERVED") return;
    const dup = reg.fields.some((f) => f.msb === br.msb && f.lsb === br.lsb && f.name === fname);
    if (dup) return;
    reg.fields.push({
      bits: br.bitsLabel,
      msb: br.msb,
      lsb: br.lsb,
      width: br.width,
      maskHex: br.maskHex,
      name: fname,
      description: (desc || cleanRaw).slice(0, 140),
      access: access === "-" ? "" : access.toUpperCase(),
      reset: reset === "-" ? "" : reset,
    });
  };

  // Remember TI register context across pages (e.g. Configuration Register spans p.22-24)
  let tiActiveReg = null;

  for (const pg of pages) {
    const pno = pg.page;
    const rows = pg.rows || [];
    const pageBlob = rows.map((r) => r.line).join("\n");
    const isPinPage = /\b(?:Pin[\s-]+(?:Overview|Definitions|Layout|Functions|Assignments|Descriptions?|Multiplexing|Configuration|out)|Pinning|GPIO\s+Functions|IO\s+MUX|Alternate\s+Function|Pinout)\b/i.test(pageBlob);
    const isSpecPage = /\b(?:Absolute\s+Maximum\s+Ratings|Recommended\s+Operating\s+Conditions|Electrical\s+Characteristics|DC\s+Characteristics|Power\s+Supply|Power\s+Consumption|Thermal\s+Characteristics)\b/i.test(pageBlob);
    const isRegMapPage = /\b(?:Register\s+(?:Maps?|Set|Summary|Description|Definitions)|Memory\s+map|List\s+of\s+Registers|Control\s+Register\s+Summary|Mnemonic)\b/i.test(pageBlob);
    const textLines = [];
    let inSpecTable = false;

    inBitfieldTable = false;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const cells = row.cells;
      const joined = cells.length === 1 ? cells[0] : cells.join(" ");
      textLines.push(joined);

      if (row.pinTable) {
        for (const pin of pinTableRows(rows, i, title, metaOverride.fileName || "", pno)) {
          if (!tablePins.has(pin.pinNo)) tablePins.set(pin.pinNo, pin);
        }
      }
      if (isSpecPage && cells.length >= 3) {
        if (/^parameter$/i.test(cells[0]) && /\bunits?$/i.test(joined)
          && (/\bmin\b/i.test(joined) || /^(?:MIN\s*\|\s*(?:TYP\s*\|\s*)?MAX)\b/i.test(rows[i + 1]?.line || ""))) {
          inSpecTable = true;
        } else if (inSpecTable && /^(?:V|mV|µV|μV|mA|µA|μA|A|kHz|MHz|Hz|°C|ns|µs|μs|ms|Ω|kΩ|pF|dB|ppm|m?%|LSB|bits)$/.test(cells.at(-1))
          && /^[-−+±]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cells.at(-2)) && /^[a-z][a-z\d /()+−-]{2,63}$/i.test(cells[0])) {
          tableSpecs.push({ parameter: cells[0], value: cells.slice(1).join(" | ").slice(0, 160), category: "Electrical", page: pno, sig: joined.slice(0, 70).toLowerCase() });
        }
      }

      if (HEADER_NOISE_RE.test(joined)) continue;
      const hasRegister = /register/i.test(joined);

      // ── 1A. RP2040 / ARM SoC detail heading: "IO_BANK0: PROC1_INTE3 Register" ──
      const mDetailReg = hasRegister && joined.match(/^([A-Z][A-Z0-9_]{1,24})\s*:\s*([A-Z][A-Z0-9_]{1,36})\s+Register\b/);
      if (mDetailReg) {
        currentPeriph = mDetailReg[1];
        let offset = "";
        let desc = "";
        for (let k = i + 1; k < Math.min(i + 8, rows.length); k++) {
          const nxt = rows[k].cells.join(" ");
          const mOff = nxt.match(/\bOffset\b\s*[:|]?\s*(0x[0-9a-fA-F]{1,8}|[0-9a-fA-F]{2,8}h)\b/i);
          if (mOff && !offset) offset = parseHexAddr(mOff[1]);
          if (/^Description$/i.test(nxt) && rows[k + 1]) {
            desc = rows[k + 1].cells.join(" ").slice(0, 140);
          }
        }
        activeDetailReg = upsertRegister({
          peripheral: mDetailReg[1],
          name: mDetailReg[2],
          offset,
          description: desc,
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        inBitfieldTable = false;
        continue;
      }

      // ── 1B. Bosch detail heading: 'Table 22: Register 0xF4 “ctrl_meas”' or '5.4.5 Register 0xF4 "ctrl_meas"' ──
      const mBoschReg = hasRegister && joined.match(/Register\s+(0x[0-9a-fA-F]{2,4})\s*[“"']([A-Za-z0-9_]{2,32})[”"']/i);
      if (mBoschReg && !/\.{4,}/.test(joined)) {
        activeDetailReg = upsertRegister({
          peripheral: "",
          name: mBoschReg[2],
          offset: parseHexAddr(mBoschReg[1]),
          description: "",
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        inBitfieldTable = false;
        continue;
      }

      // ── 1C. TI section heading:
      //   "7.1.1 Configuration Register (00h) (Read/Write)"
      //   "8.6.2.1 Configuration Register (address = 00h) [reset = 399Fh]"
      //   "8.1.3 Config Register (P[1:0] = 01b) [reset = 8583h]" ──
      const mTiHeading = hasRegister && joined.match(/^(?:\d+(?:\.\d+)*\s+)?([A-Za-z][A-Za-z0-9/_\-\s]{1,32}?)\s+Register\s*\(\s*(?:(?:address|offset|P\[\d+:\d+\])\s*=\s*)?(0x[0-9a-fA-F]{1,4}|[0-9a-fA-F]{2,4}h|[01]{2,4}b)\s*\)(?:\s*\[reset\s*=\s*(0x[0-9a-fA-F]+|[0-9a-fA-F]{2,4}h)\])?(?:\s*\([^)]{1,24}\))?\s*$/i);
      if (mTiHeading && !/\.{4,}/.test(joined)) {
        const rawTitle = mTiHeading[1].trim();
        const words = rawTitle.split(/\s+/);
        const hasProseWord = /\b(?:the|in|of|has|is|are|was|for|with|from|when|that|this|single|bits?|mode\s+control|see|table)\b/i.test(rawTitle);
        if (words.length <= 4 && !hasProseWord) {
          const regName = rawTitle.replace(/\s+/g, "_");
          const rawAddr = mTiHeading[2];
          const normAddr = /b$/i.test(rawAddr) ? binaryToHex(rawAddr) : parseHexAddr(rawAddr);
          const rawRst = mTiHeading[3] ? parseHexAddr(mTiHeading[3]) : "";
          activeDetailReg = upsertRegister({
            peripheral: "",
            name: regName,
            offset: normAddr,
            reset: rawRst,
            description: rawTitle + " Register",
            page: pno,
            isDetail: true,
          });
          tiActiveReg = activeDetailReg;
          inBitfieldTable = false;
          continue;
        }
      }

      // ── 1C2. TI dual-register heading: "8.1.4 Lo_thresh (P[1:0] = 10b) [reset = 8000h] and Hi_thresh (P[1:0] = 11b) [reset = 7FFFh] Registers" ──
      if (hasRegister && /P\[\d+:\d+\]\s*=\s*[01]+b/i.test(joined) && /\bRegisters?\b/i.test(joined) && !/\.{4,}/.test(joined)) {
        const pairMatches = [...joined.matchAll(/([A-Za-z][A-Za-z0-9_]{2,24})\s*\(\s*P\[\d+:\d+\]\s*=\s*([01]{2,4}b)\s*\)(?:\s*\[reset\s*=\s*([0-9a-fA-F]{2,4}h)\])?/gi)];
        if (pairMatches.length >= 1) {
          for (const pm of pairMatches) {
            activeDetailReg = upsertRegister({
              peripheral: "",
              name: pm[1],
              offset: binaryToHex(pm[2]),
              reset: pm[3] ? parseHexAddr(pm[3]) : "",
              description: `${pm[1]} Register`,
              bitWidth: 16,
              page: pno,
              isDetail: true,
            });
            tiActiveReg = activeDetailReg;
          }
          inBitfieldTable = false;
          continue;
        }
      }

      // ── 1C3. Analog Devices detail heading: "Register 0x2D—POWER_CTL (Read/Write)" ──
      const mAdiHeading = hasRegister && joined.match(/Register\s+(0x[0-9a-fA-F]{2,4})\s*[—–-]\s*([A-Z][A-Z0-9_]{1,28})\s*(?:\(([^)]{1,24})\))?/);
      if (mAdiHeading && !/\.{4,}/.test(joined)) {
        activeDetailReg = upsertRegister({
          peripheral: "",
          name: mAdiHeading[2],
          offset: parseHexAddr(mAdiHeading[1]),
          access: mAdiHeading[3] ? (/only/i.test(mAdiHeading[3]) ? "RO" : "RW") : "",
          bitWidth: 8,
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        inBitfieldTable = false;
        continue;
      }

      // ── 1C4. NXP detail heading: "Table 5. MODE1 - Mode register 1 (address 00h) bit description" ──
      const mNxpHeading = /table/i.test(joined) && joined.match(/Table\s+\d+\.\s*([A-Z][A-Z0-9_]{1,24})\s*[-–—]\s*([^(]{3,60})\(address\s+(0x[0-9a-fA-F]{2}|[0-9a-fA-F]{2}h)\)\s*bit\s+description/i);
      if (mNxpHeading) {
        activeDetailReg = upsertRegister({
          peripheral: "",
          name: mNxpHeading[1],
          offset: parseHexAddr(mNxpHeading[3]),
          description: mNxpHeading[2].trim(),
          bitWidth: 8,
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        inBitfieldTable = true;
        continue;
      }

      // ── 1C5. ADI horizontal bit-diagram row: "D7 | D6 | D5 | D4 | D3 | D2 | D1 | D0" (or D7..D4 / D3..D0) ──
      const dBits = activeDetailReg && cells.length >= 4 && cells.filter((c) => /^D[0-7]$/.test(c));
      if (dBits && dBits.length >= 4 && dBits.length <= 8) {
        const bitNums = dBits.map((c) => Number(c.slice(1)));
        const isDescending = bitNums.every((n, idx) => idx === 0 || n === bitNums[idx - 1] - 1);
        if (isDescending) {
          // Look ahead 1..3 rows in case 2-column prose interleaves between the D7..D0 header and field row
          for (let look = 1; look <= 3 && i + look < rows.length; look++) {
            const candCells = rows[i + look].cells.filter((c) => c.length <= 24);
            const tokCount = candCells.filter((c) => /^[01xX\-—]+$/.test(c) || /^[A-Za-z][A-Za-z0-9_]{1,18}$/.test(c)).length;
            if (candCells.length >= 4 && candCells.length <= bitNums.length && tokCount >= Math.max(3, candCells.length - 1)) {
              for (let bIdx = 0; bIdx < candCells.length; bIdx++) {
                const tok = candCells[bIdx].trim();
                if (!tok || /^[01xX\-—]+$/.test(tok) || /^(?:Reserved|source|setting)$/i.test(tok) || !/^[A-Za-z][A-Za-z0-9_]{1,18}$/.test(tok)) continue;
                const msb = bitNums[bIdx];
                const lsb = (bIdx === candCells.length - 1 && candCells.length < bitNums.length)
                  ? bitNums[bitNums.length - 1]
                  : msb;
                const width = msb - lsb + 1;
                const mask = 2 ** width - 1;
                addFieldToReg(
                  activeDetailReg,
                  { bitsLabel: msb === lsb ? `${msb}` : `${msb}:${lsb}`, msb, lsb, width, maskHex: "0x" + mask.toString(16).toUpperCase() },
                  tok,
                  `${tok} bit${width > 1 ? "s" : ""} [${msb === lsb ? msb : `${msb}:${lsb}`}]`,
                  activeDetailReg.access || "RW",
                  ""
                );
              }
              break;
            }
          }
        }
      }

      // ── 1D. Generic "REG_NAME Register (Offset = 0x...)" ──
      const mGenericDetail = hasRegister && joined.match(/^([A-Z][A-Z0-9_]{2,32})\s+Register\b.*?(0x[0-9a-fA-F]{1,8}|[0-9a-fA-F]{2,8}h)?/);
      if (mGenericDetail && !/^Table\b/i.test(joined) && !/\.{4,}/.test(joined)) {
        activeDetailReg = upsertRegister({
          peripheral: currentPeriph,
          name: mGenericDetail[1],
          offset: parseHexAddr(mGenericDetail[2] || ""),
          description: "",
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        inBitfieldTable = false;
        continue;
      }

      // ── 1E. TI bitfield narrative pair: "AVG: | Averaging Mode" followed by "Bits 9–11 | Determines..." ──
      const mTiField = cells[0].match(/^([A-Z][A-Z0-9_]{1,14}):$/);
      if (mTiField && rows[i + 1]) {
        const nextRow = rows[i + 1];
        const nextFirst = nextRow.cells[0] || "";
        if (/^Bits?\s+\d/i.test(nextFirst)) {
          const br = parseBitRange(nextFirst);
          if (br) {
            const targetReg = activeDetailReg || tiActiveReg || upsertRegister({
              name: "CONFIGURATION",
              offset: "",
              description: "Device Configuration Register",
              page: pno,
              isDetail: true,
            });
            const fDesc = `${cells.slice(1).join(" ")} — ${nextRow.cells.slice(1).join(" ")}`.replace(/^ — /, "");
            addFieldToReg(targetReg, br, mTiField[1], fDesc, "RW", "");
            continue;
          }
        }
      }

      // ── 1F. Bosch bitfield row: "Bit 7, 6, 5 | osrs_t[2:0] | Controls oversampling..." ──
      if (activeDetailReg && /^Bits?\s+\d/i.test(cells[0] || "") && cells.length >= 2) {
        const br = parseBitRange(cells[0]);
        if (br && /^[A-Za-z][A-Za-z0-9_\[\]:]*$/.test(cells[1])) {
          addFieldToReg(activeDetailReg, br, cells[1], cells.slice(2).join(" "), "RW", "");
          continue;
        }
      }

      // ── 1G. Standard bitfield table header ("Bits | Description | Type | Reset" or NXP "Bit | Symbol | Access | Value | Description") ──
      if (/\bBits?\b/i.test(cells[0] || "") && cells.length >= 3 && /\b(?:Description|Name|Field|Symbol|Type|Access|Reset)\b/i.test(joined)) {
        inBitfieldTable = true;
        continue;
      }

      if (inBitfieldTable && activeDetailReg && cells.length >= 2) {
        // Reject bracketed footnote markers like "[1]" or "[4]" (NXP footnotes below bit tables)
        if (/^\[\d+\]$/.test((cells[0] || "").trim())) continue;
        const br = parseBitRange(cells[0]);
        if (br) {
          const rawField = (cells[1] || "").trim();
          // Reject page footers ("26 | Submit Documentation Feedback | Copyright...")
          if (/^(?:Submit\s+Documentation|Copyright|www\.|Product\s+Folder|Page\s+\d)/i.test(rawField)) {
            continue;
          }
          const access = (cells.find((c, idx) => idx >= 2 && /^(?:RW|RO|WO|WC|SC|R\/W\*?|R|W|RC|W1C|-)$/i.test(c)) || "").toUpperCase();
          const reset = cells.find((c, idx) => idx >= 2 && /^(?:0x[0-9a-fA-F]+|[01]+b?|-)$/i.test(c)) || "";
          // Reject numbered prose/enum lines ("0* | Restart disabled.", "4 | When the SLEEP bit...") that lack both Access and Reset columns
          const isProseSubRow = /\s/.test(rawField) && !access && !reset && /^(?:\d+\*?)$/.test(cells[0].trim());
          if (!isProseSubRow) {
            const descText = cells.length >= 4 && /^[A-Za-z][A-Za-z0-9_\[\]:]*$/.test(rawField) ? cells.slice(3).join(" ").trim() || rawField : rawField;
            addFieldToReg(activeDetailReg, br, rawField, descText, access.replace("*", ""), reset);
          }
          continue;
        } else if (/^(?:Table|Section|\d+\.\d+)/i.test(cells[0])) {
          inBitfieldTable = false;
        }
      }

      // ── 2A0. Analog Devices Register Map row: "0x2D | 45 | POWER_CTL | R/W | 00000000 | Power-saving features control" ──
      const addr0 = cells.length >= 2 ? parseHexAddr(cells[0]) : "";
      if (addr0 && cells.length >= 5 && /^\d{1,3}$/.test(cells[1]) && /^[A-Za-z][A-Za-z0-9_]{1,28}$/.test(cells[2]) && /^(?:R\/W|R|W|RO|RW)$/i.test(cells[3])) {
        const rstHex = binaryToHex(cells[4]) || parseHexAddr(cells[4]);
        upsertRegister({
          peripheral: "",
          name: cells[2],
          offset: addr0,
          access: cells[3].replace("/", ""),
          reset: rstHex,
          bitWidth: 8,
          description: cells.slice(5).join(" ").slice(0, 140),
          page: pno,
          isDetail: false,
        });
        continue;
      }

      // ── 2A0b. TDK/InvenSense MPU-6050 Register Map row: "6B | 107 | PWR_MGMT_1 | R/W | SLEEP | CYCLE | - | TEMP_DIS | CLKSEL[2:0]" ──
      if (isRegMapPage && cells.length >= 5 && /^[0-9A-Fa-f]{2}$/.test(cells[0]) && /^\d{1,3}$/.test(cells[1]) && /^[A-Z][A-Z0-9_]{2,28}$/.test(cells[2]) && /^(?:R\/W|R|W)$/i.test(cells[3])) {
        const reg = upsertRegister({
          peripheral: "",
          name: cells[2],
          offset: "0x" + cells[0].toLowerCase(),
          access: cells[3].replace("/", ""),
          bitWidth: 8,
          description: `${cells[2]} (8-bit register)`,
          page: pno,
          isDetail: false,
        });
        if (reg) {
          const toks = cells.slice(4).map((t) => t.trim()).filter(Boolean);
          const tokWidth = (t) => {
            const m = t.match(/\[(\d+):(\d+)\]$/);
            return m ? Math.abs(Number(m[1]) - Number(m[2])) + 1 : 1;
          };
          const totalW = toks.reduce((s, t) => s + tokWidth(t), 0);
          const lastEndsAtZero = toks.length > 0 && /\[\d+:0\]$/.test(toks[toks.length - 1]);
          let cursor = (totalW < 8 && lastEndsAtZero) ? totalW - 1 : 7;
          for (const tok of toks) {
            if (cursor < 0) break;
            if (!tok || /^[-—–01]+$/.test(tok)) {
              cursor -= 1;
              continue;
            }
            const mSpan = tok.match(/^([A-Za-z][A-Za-z0-9_]*)\[(\d+):(\d+)\]$/);
            if (mSpan) {
              const spanW = Math.abs(Number(mSpan[2]) - Number(mSpan[3])) + 1;
              const msb = cursor;
              const lsb = Math.max(0, cursor - spanW + 1);
              const w = msb - lsb + 1;
              const mask = 2 ** w - 1;
              addFieldToReg(
                reg,
                { bitsLabel: msb === lsb ? `${msb}` : `${msb}:${lsb}`, msb, lsb, width: w, maskHex: "0x" + mask.toString(16).toUpperCase() },
                mSpan[1],
                `${tok} [${msb}:${lsb}]`,
                reg.access || "RW",
                ""
              );
              cursor = lsb - 1;
            } else if (/^[A-Za-z][A-Za-z0-9_]{1,22}$/.test(tok)) {
              addFieldToReg(
                reg,
                { bitsLabel: `${cursor}`, msb: cursor, lsb: cursor, width: 1, maskHex: "0x1" },
                tok,
                `${tok} [bit ${cursor}]`,
                reg.access || "RW",
                ""
              );
              cursor -= 1;
            }
          }
        }
        continue;
      }

      // ── 2A0c. Maxim 8-bit Register Summary row: "0Eh | EOSC | BBSQW | CONV | RS2 | RS1 | INTCN | A2IE | A1IE | Control | —" ──
      if (addr0 && cells.length >= 10 && /^[A-Za-z][A-Za-z0-9/\-\s]{2,28}$/.test(cells[9])) {
        const bitCols = cells.slice(1, 9);
        const looksLike8Bits = bitCols.every((c) => c.length <= 14 && (/^[A-Za-z0-9_/\-]+$/.test(c) || /^[—–01]$/.test(c)));
        if (looksLike8Bits) {
          const reg = upsertRegister({
            peripheral: "",
            name: cells[9].trim().replace(/[\s/]+/g, "_"),
            offset: addr0,
            bitWidth: 8,
            description: `${cells[9].trim()} Register`,
            page: pno,
            isDetail: true,
          });
          if (reg) {
            for (let b = 0; b < 8; b++) {
              const fname = bitCols[b].trim();
              if (!fname || /^[01—–\-]+$/.test(fname)) continue;
              const bitPos = 7 - b;
              addFieldToReg(
                reg,
                { bitsLabel: `${bitPos}`, msb: bitPos, lsb: bitPos, width: 1, maskHex: "0x1" },
                fname,
                `${fname} [bit ${bitPos}]`,
                "RW",
                ""
              );
            }
          }
          continue;
        }
      }

      // ── 2A0d. Nordic nRF24L01+ Register Table: heading "01 | EN_AA | Enable..." + field row "RF_CH | 6:0 | 0000010 | R/W | Sets..." ──
      if (isRegMapPage && cells.length >= 3 && /^[0-9A-Fa-f]{2}$/.test(cells[0]) && /^[A-Z][A-Z0-9_]{2,20}$/.test(cells[1]) && cells[2].length >= 4 && !/^\d+$/.test(cells[2])) {
        activeDetailReg = upsertRegister({
          peripheral: "",
          name: cells[1],
          offset: "0x" + cells[0].toLowerCase(),
          bitWidth: 8,
          description: cells.slice(2).join(" ").slice(0, 140),
          page: pno,
          isDetail: true,
        });
        tiActiveReg = activeDetailReg;
        continue;
      }
      if (isRegMapPage && activeDetailReg && cells.length >= 4 && /^[A-Za-z][A-Za-z0-9_]{1,20}$/.test(cells[0]) && /^\d(?::\d)?$/.test(cells[1]) && /^[01xX]+$/.test(cells[2]) && /^(?:R\/W|R|W)$/i.test(cells[3])) {
        const br = parseBitRange(cells[1]);
        if (br) {
          addFieldToReg(activeDetailReg, br, cells[0], cells.slice(4).join(" ").slice(0, 140), cells[3].replace("/", ""), cells[2]);
          continue;
        }
      }

      // ── 2A1. Microchip 8-bit Register Summary row: "IOCON | 05 | BANK | MIRROR | SEQOP | DISSLW | HAEN | ODR | INTPOL | — | 0000 0000" ──
      if (isRegMapPage && cells.length >= 10 && /^[A-Z][A-Z0-9_]{2,18}$/.test(cells[0]) && /^[0-9A-Fa-f]{2}$/.test(cells[1])) {
        const bitCols = cells.slice(2, 10);
        const looksLikeBitRow = bitCols.every((c) => c.length <= 12 && (/^[A-Za-z][A-Za-z0-9_]*$/.test(c) || /^[—–\-01]$/.test(c)));
        if (looksLikeBitRow) {
          const rstBin = cells[10] ? binaryToHex(cells[10]) : "";
          const reg = upsertRegister({
            peripheral: "",
            name: cells[0],
            offset: "0x" + cells[1].toLowerCase(),
            reset: rstBin,
            bitWidth: 8,
            description: `${cells[0]} (8-bit register)`,
            page: pno,
            isDetail: false,
          });
          if (reg) {
            for (let b = 0; b < 8; b++) {
              const fname = bitCols[b];
              if (!fname || /^[—–\-01]$/.test(fname)) continue;
              const bitPos = 7 - b;
              addFieldToReg(
                reg,
                { bitsLabel: `${bitPos}`, msb: bitPos, lsb: bitPos, width: 1, maskHex: "0x1" },
                fname,
                `${fname} [bit ${bitPos}]`,
                "RW",
                ""
              );
            }
          }
          continue;
        }
      }

      // ── 2A2. NXP Register Summary row: "0 | 00 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | MODE1 | read/write | Mode register 1" ──
      if (isRegMapPage && cells.length >= 12 && /^\d{1,3}$/.test(cells[0]) && /^[0-9A-Fa-f]{2}$/.test(cells[1]) && /^[A-Z][A-Z0-9_]{2,24}$/.test(cells[10])) {
        upsertRegister({
          peripheral: "",
          name: cells[10],
          offset: "0x" + cells[1].toLowerCase(),
          access: /read\/write/i.test(cells[11] || "") ? "RW" : (/read/i.test(cells[11] || "") ? "RO" : ""),
          bitWidth: 8,
          description: cells.slice(12).join(" ").slice(0, 140),
          page: pno,
          isDetail: false,
        });
        continue;
      }

      // ── 2A. TI Register Summary row: "00h | Configuration Register | ... | 4127 | R/W" ──
      if (addr0 && cells.length >= 2) {
        if (/^[A-Z][A-Z0-9_]{2,34}$/.test(cells[1])) {
          // Standard ARM / RP2040 summary row ("0x0f0 | INTR0 | Raw Interrupts")
          upsertRegister({
            peripheral: currentPeriph,
            name: cells[1],
            offset: addr0,
            description: cells.slice(2).join(" ").slice(0, 140),
            page: pno,
            isDetail: false,
          });
          continue;
        } else if (/Register\b/i.test(cells[1])) {
          // TI summary row ("00h | Configuration Register | ... | 4127 | R/W")
          const cleanName = cells[1].replace(/\s+Register\b/i, "").trim();
          const acc = cells.find((c) => /^(?:R\/?\s*W|R|W|RO|RW)$/i.test(c)) || "";
          const rst = cells.find((c, idx) => idx >= 2 && /^[0-9A-Fa-f]{4}$/.test(c)) || "";
          const reg = upsertRegister({
            peripheral: "",
            name: cleanName,
            offset: addr0,
            reset: rst ? "0x" + rst.toLowerCase() : "",
            access: acc.replace(/\s+/g, ""),
            description: cells.slice(1).join(" ").slice(0, 140),
            page: pno,
            isDetail: false,
          });
          if (reg && addr0 === "0x00") tiActiveReg = reg;
          continue;
        }
      }

      // ── 2B. Bosch Memory Map row: "ctrl_meas | 0xF4 | osrs_t[2:0] | osrs_p[2:0] | mode[1:0] | 0x00" ──
      const addr1 = parseHexAddr(cells[1] || "");
      if (addr1 && cells.length >= 2 && /^[A-Za-z][A-Za-z0-9_]{1,34}$/.test(cells[0])) {
        const isLowerBosch = isRegMapPage || /^[a-z][a-z0-9_]{2,}$/.test(cells[0]);
        const isUpperBase = /^[A-Z][A-Z0-9_]{2,34}$/.test(cells[0]);
        if (isLowerBosch || isUpperBase) {
          const rst = cells.slice(2).reverse().find((c) => /^0x[0-9a-fA-F]{2,8}$/i.test(c)) || "";
          const desc = cells.slice(2).filter((c) => c !== rst).join(" · ").slice(0, 140);
          upsertRegister({
            peripheral: currentPeriph,
            name: cells[0],
            offset: addr1,
            reset: rst.toLowerCase(),
            description: desc,
            page: pno,
            isDetail: false,
          });
          continue;
        }
      }

      // ── 3. Pinout Extraction (3 vendor layouts) ──
      // Layout A (Espressif / RP2040): PinNo in col 0 ("21 | SPICS0 | IO | ..." or "20 | SPI0 RX | UART1 TX ...")
      if (isPinPage && cells.length >= 4 && /^\d{1,3}$/.test(cells[0])) {
        const pinNum = Number(cells[0]);
        if (pinNum <= 256) {
          const c1 = cells[1];
          const isNamedPinRow =
            /^(?:IO|I|O|P|AI|AO|I\/O|NC|GND|PWR|Analog|Power|Digital)$/i.test(cells[2] || "") ||
            /^(?:GPIO\d+|P[A-K]\d+|SPIC[SLK]|SPID|SPIQ|U\d+(?:RXD|TXD)|MT(?:MS|DI|CK|DO)|CHIP_EN|VDDA|VDD|GND|XTAL|LNA|ADC)/i.test(c1);

          if (isNamedPinRow) {
            const name = c1;
            const pinType = cells[2] || "";
            const funcs = cells.slice(3).join(" · ");
            const key = `${pinNum}:${name}`;
            if (!pinsMap.has(key)) {
              pinsMap.set(key, {
                pinNo: pinNum,
                name,
                type: pinType,
                functions: funcs.slice(0, 180),
                tags: detectTags(`${name} ${pinType} ${funcs}`),
                page: pno,
              });
            }
          } else {
            const funcsList = cells.slice(1).filter((s) => s !== "-" && s.length <= 36);
            const joinedFuncs = funcsList.join(" · ");
            const tags = detectTags(joinedFuncs);
            if (tags.length >= 2) {
              const name = `GPIO${pinNum}`;
              const key = `GPIO:${pinNum}`;
              if (!pinsMap.has(key)) {
                pinsMap.set(key, {
                  pinNo: pinNum,
                  name,
                  type: "GPIO",
                  functions: joinedFuncs.slice(0, 220),
                  tags,
                  page: pno,
                });
              }
            }
          }
        }
      }

      // Layout B (TI / Bosch / NXP):
      //   Single package: "A0 | 2 | Digital input | Address pin..."
      //   Dual package (NXP/TI): "LED12 | 19 | 16 | O | LED driver 12" or "IN+ | 1 | 8 | Positive differential..."
      if (isPinPage && cells.length >= 3 && /^[A-Za-z][A-Za-z0-9_+\-–/]{0,18}$/.test(cells[0]) && /^\d{1,3}$/.test(cells[1])) {
        const pinNum = Number(cells[1]);
        const name = cells[0];
        const col2 = cells[2] || "";
        const isNoiseName = /^(?:Table|Figure|Pin|Page|Note|Section|Package|Top|View)$/i.test(name);
        if (pinNum <= 256 && !isNoiseName) {
          // Case B1: Dual-package table ("LED12 | 19 | 16 | O | LED driver 12" or "IN+ | 1 | 8 | Positive shunt...")
          if (/^\d{1,3}$/.test(col2) && cells.length >= 4 && !/^\d/.test(cells[3]) && cells[3].length >= 1) {
            const isShortType = /^(?:I|O|I\/O|IO|P|NC|Input|Output|Analog|Digital|Power|power supply|ground)$/i.test(cells[3].trim());
            const pinType = isShortType ? cells[3].trim() : (/^(?:VDD|VSS|GND|VS)$/i.test(name) ? "Power" : "I/O");
            const funcs = (isShortType ? cells.slice(4) : cells.slice(3)).join(" ").trim() || pinType;
            // Reject package pinout diagrams where col 3 is just another short pin name like "SCL" or "AIN3"
            if (funcs.length >= 4 && !/^\d+\s+[A-Z]/.test(col2)) {
              const key = `${pinNum}:${name}`;
              const prev = pinsMap.get(key);
              if (!prev || funcs.length > prev.functions.length) {
                pinsMap.set(key, {
                  pinNo: pinNum,
                  name,
                  type: pinType,
                  functions: funcs.slice(0, 180),
                  tags: detectTags(`${name} ${pinType} ${funcs}`),
                  page: pno,
                });
              }
            }
          } else if (!/^\d+$/.test(col2) && !/^\d+\s+[A-Za-z]/.test(col2) && col2.length >= 2 && !/^PCA\d+/i.test(col2)) {
            // Case B2: Standard single-package row ("A0 | 2 | Digital input | Address pin...")
            const pinType = col2;
            const funcs = cells.slice(3).join(" ").trim() || pinType;
            const key = `${pinNum}:${name}`;
            const prev = pinsMap.get(key);
            if (!prev || funcs.length > prev.functions.length) {
              pinsMap.set(key, {
                pinNo: pinNum,
                name,
                type: pinType,
                functions: funcs.slice(0, 180),
                tags: detectTags(`${name} ${pinType} ${funcs}`),
                page: pno,
              });
            }
          }
        }
      }

      // Layout C: Named Power/Control descriptions ("IOVDD | Power supply for digital GPIOs...")
      if ((isPinPage || isSpecPage) && cells.length >= 2 && /^(?:IOVDD|DVDD|AVDD|VDDIO|VDD[A-Z0-9_]*|VSS[A-Z0-9_]*|GND|RUN|RESET|CHIP_EN|NRST|SWCLK|SWDIO|TESTEN|VREG_[A-Z]+|USB_VDD|ADC_AVDD|VS)$/i.test(cells[0]) && !/^\d{1,3}$/.test(cells[1])) {
        const name = cells[0];
        const desc = cells.slice(1).join(" ").slice(0, 180);
        const key = `NAMED:${name}`;
        if (!pinsMap.has(key) && desc.length >= 8) {
          pinsMap.set(key, {
            pinNo: null,
            name,
            type: /VDD|GND|VSS|VREG|^VS$/i.test(name) ? "Power" : "Control",
            functions: desc,
            tags: detectTags(`${name} ${desc}`),
            page: pno,
          });
        }
      }

      // ── 4. Electrical / Absolute Maximum / Operating Specs ──
      if (isSpecPage && cells.length >= 2) {
        const hasUnit = /(?:-?\d+(?:\.\d+)?\s*(?:V|mV|mA|μA|uA|A|MHz|kHz|GHz|°C|ns|μs|us|ms|Ω|kΩ|pF|dBm|hPa))\b/.test(joined);
        const hasSpecWord = /\b(?:voltage|current|temperature|supply|VDD|IOVDD|DVDD|VREG|frequency|clock|storage|ambient|junction|ESD|max|min|typical|nominal|input|output|VIH|VIL|VOH|VOL|range|pressure|humidity)\b/i.test(joined);
        if (hasUnit && hasSpecWord && joined.length >= 12 && joined.length <= 240) {
          const sig = joined.slice(0, 70).toLowerCase();
          if (!specsSeen.has(sig) && specs.length < 120) {
            specsSeen.add(sig);
            specs.push({
              parameter: cells[0].slice(0, 64),
              value: cells.slice(1).join(" | ").slice(0, 160),
              category: /max|rating|esd|storage/i.test(pageBlob.slice(0, 400)) ? "Absolute Max" : "Electrical",
              page: pno,
            });
          }
        }
      }
    }
    pageTexts.push({ page: pno, text: textLines.join("\n") });
  }

  for (const { sig, ...spec } of tableSpecs) {
    if (!specsSeen.has(sig) && specs.length < 120) {
      specsSeen.add(sig);
      specs.push(spec);
    }
  }

  const registers = [...registersMap.values()].map((r) => {
    r.fields.sort((a, b) => b.msb - a.msb);
    r.bitWidth = inferBitWidth(r.fields, r.reset, r.explicitWidth || 0);
    return r;
  }).sort((a, b) => {
    const fa = b.fields.length - a.fields.length;
    if (fa !== 0) return fa;
    return a.page - b.page;
  });

  const isRegisterMap = /\bRegister Map\b/i.test(pageTexts[0]?.text || "");
  const pinEntries = tablePins.size ? [...tablePins.values()] : [...pinsMap.values()];
  if (!pinEntries.length && isRegisterMap) {
    const references = registerMapReferences(pages);
    pinEntries.push(...references.pins);
    specs.push(...references.specs.slice(0, 120 - specs.length));
  }
  const pins = pinEntries.sort((a, b) => {
    if (a.pinNo !== null && b.pinNo !== null) return a.pinNo - b.pinNo;
    if (a.pinNo !== null) return -1;
    if (b.pinNo !== null) return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    meta: {
      title,
      fileName: metaOverride.fileName || "",
      totalPages: pages.length,
      parseMs: Date.now() - t0,
      registerCount: registers.length,
      bitfieldRegisterCount: registers.filter((r) => r.fields.length > 0).length,
      pinCount: pins.length,
      specCount: specs.length,
    },
    registers,
    pins,
    specs,
    pageTexts,
  };
}

/**
 * Fast local full-text search across datasheet pages with context snippets.
 */
export function searchDatasheetPages(index, query, limit = 25) {
  const q = (query || "").trim();
  if (!q || !index?.pageTexts) return [];
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  for (const pt of index.pageTexts) {
    const low = pt.text.toLowerCase();
    let score = 0;
    let firstPos = -1;
    for (const t of terms) {
      let pos = low.indexOf(t);
      if (pos === -1) {
        score = 0;
        break;
      }
      if (firstPos === -1 || pos < firstPos) firstPos = pos;
      let count = 0;
      while (pos !== -1 && count < 12) {
        count++;
        pos = low.indexOf(t, pos + t.length);
      }
      score += count;
    }
    if (score > 0) {
      const start = Math.max(0, firstPos - 80);
      const end = Math.min(pt.text.length, firstPos + 200);
      const snippet = pt.text.slice(start, end).replace(/\s+/g, " ").trim();
      hits.push({ page: pt.page, score, snippet });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.page - b.page);
  return hits.slice(0, limit);
}
