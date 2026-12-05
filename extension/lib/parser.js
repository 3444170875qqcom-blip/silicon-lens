// SiliconLens v0.2 — Multi-vendor pure client-side semiconductor datasheet parser
// Verified on real official PDFs: Raspberry Pi RP2040, Espressif ESP32-C3, TI INA226, Bosch BME280.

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
  return rows;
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
  let m = s.match(/^0x([0-9a-fA-F]{1,8})$/i);
  if (m) return "0x" + m[1].toLowerCase();
  m = s.match(/^([0-9a-fA-F]{2,8})h$/i);
  if (m) return "0x" + m[1].toLowerCase();
  return "";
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
      const mask = width >= 32 ? 0xffffffff : (((1 << width) - 1) >>> 0);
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
      const mask = width >= 32 ? 0xffffffff : (((1 << width) - 1) >>> 0);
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
  const chipRe = /\b(?:STM32[A-Z0-9]*|ESP32[-A-Z0-9]*|RP2040|RP2350|nRF\d+|ATmega\d+|ATtiny\d+|MSP430[A-Z0-9]*|LPC\d+|SAM[DE]\d+|IMX\d+|GD32[A-Z0-9]*|CH32[A-Z0-9]*|TMS320[A-Z0-9]*|BME\d+|BMP\d+|BMI\d+|BNO\d+|MPU\d+|INA\d+|ADS\d+|TPS\d+|DRV\d+|LM\d+|AD\d{4}|MAX\d+|MCP\d+|TCA\d+|PCA\d+|ST77\d+)\b/i;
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

function inferBitWidth(fields, resetStr = "") {
  let maxBit = 0;
  for (const f of fields || []) {
    if (f.msb > maxBit) maxBit = f.msb;
  }
  if (maxBit > 15) return 32;
  if (maxBit > 7) return 16;
  const rClean = (resetStr || "").replace(/^0x/i, "").replace(/[^0-9a-fA-F]/g, "");
  if (rClean.length > 4) return 32;
  if (rClean.length > 2) return 16;
  return maxBit > 0 ? 8 : 32;
}

/**
 * Extract structured registers, bitfields, pinouts, electrical specs, and full-text page index.
 */
export function buildHardwareIndex(pages, metaOverride = {}) {
  const t0 = Date.now();
  const registersMap = new Map();
  const pinsMap = new Map();
  const specs = [];
  const specsSeen = new Set();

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
      for (const [, v] of registersMap) {
        if (v.name === normName && (!periph || !v.peripheral || v.peripheral === periph)) {
          existing = v;
          break;
        }
        if (normOffset && v.offset === normOffset && normName.includes(v.name.slice(0, 5))) {
          existing = v;
          break;
        }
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
        bitWidth: 32,
        fields: [],
      };
      registersMap.set(key, existing);
    } else {
      if (periph && !existing.peripheral) existing.peripheral = periph;
      if (normOffset && !existing.offset) existing.offset = normOffset;
      if (entry.reset && !existing.reset) existing.reset = entry.reset;
      if (entry.access && !existing.access) existing.access = entry.access;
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
    const isPinPage = /\b(?:Pin[\s-]+(?:Overview|Definitions|Layout|Functions|Assignments|Descriptions?|Multiplexing|Configuration|out)|GPIO\s+Functions|IO\s+MUX|Alternate\s+Function|Pinout)\b/i.test(pageBlob);
    const isSpecPage = /\b(?:Absolute\s+Maximum\s+Ratings|Recommended\s+Operating\s+Conditions|Electrical\s+Characteristics|DC\s+Characteristics|Power\s+Supply|Power\s+Consumption|Thermal\s+Characteristics)\b/i.test(pageBlob);
    const isRegMapPage = /\b(?:Register\s+(?:Maps?|Set|Summary|Description)|Memory\s+map|List\s+of\s+Registers)\b/i.test(pageBlob);

    inBitfieldTable = false;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const cells = row.cells;
      const joined = cells.join(" ");

      if (HEADER_NOISE_RE.test(joined)) continue;

      // ── 1A. RP2040 / ARM SoC detail heading: "IO_BANK0: PROC1_INTE3 Register" ──
      const mDetailReg = joined.match(/^([A-Z][A-Z0-9_]{1,24})\s*:\s*([A-Z][A-Z0-9_]{1,36})\s+Register\b/);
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
      const mBoschReg = joined.match(/Register\s+(0x[0-9a-fA-F]{2,4})\s*[“"']([A-Za-z0-9_]{2,32})[”"']/i);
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

      // ── 1C. TI section heading: "7.1.1 Configuration Register (00h) (Read/Write)" or "Configuration Register (00h)" ──
      const mTiHeading = joined.match(/^(?:\d+(?:\.\d+)*\s+)?([A-Za-z][A-Za-z0-9/\-\s]{1,32}?)\s+Register\s*\(\s*(0x[0-9a-fA-F]{1,4}|[0-9a-fA-F]{2,4}h)\s*\)(?:\s*\([^)]{1,24}\))?\s*$/i);
      if (mTiHeading && !/\.{4,}/.test(joined)) {
        const rawTitle = mTiHeading[1].trim();
        const words = rawTitle.split(/\s+/);
        const hasProseWord = /\b(?:the|in|of|has|is|are|was|for|with|from|when|that|this|single|bits?|mode\s+control|see|table)\b/i.test(rawTitle);
        if (words.length <= 4 && !hasProseWord) {
          const regName = rawTitle.replace(/\s+/g, "_");
          activeDetailReg = upsertRegister({
            peripheral: "",
            name: regName,
            offset: parseHexAddr(mTiHeading[2]),
            description: rawTitle + " Register",
            page: pno,
            isDetail: true,
          });
          tiActiveReg = activeDetailReg;
          inBitfieldTable = false;
          continue;
        }
      }

      // ── 1D. Generic "REG_NAME Register (Offset = 0x...)" ──
      const mGenericDetail = joined.match(/^([A-Z][A-Z0-9_]{2,32})\s+Register\b.*?(0x[0-9a-fA-F]{1,8}|[0-9a-fA-F]{2,8}h)?/);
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
              offset: "0x00",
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

      // ── 1G. Standard bitfield table header ("Bits | Description | Type | Reset") ──
      if (/\bBits?\b/i.test(cells[0] || "") && cells.length >= 3 && /\b(?:Description|Name|Field|Type|Access|Reset)\b/i.test(joined)) {
        inBitfieldTable = true;
        continue;
      }

      if (inBitfieldTable && activeDetailReg && cells.length >= 2) {
        const br = parseBitRange(cells[0]);
        if (br) {
          const rawField = (cells[1] || "").trim();
          const access = (cells.find((c, idx) => idx >= 2 && /^(?:RW|RO|WO|WC|SC|R\/W|R|W|RC|W1C|-)$/i.test(c)) || "").toUpperCase();
          const reset = cells.find((c, idx) => idx >= 2 && /^(?:0x[0-9a-fA-F]+|[01]+b?|-)$/i.test(c)) || "";
          addFieldToReg(activeDetailReg, br, rawField, rawField, access, reset);
          continue;
        } else if (/^(?:Table|Section|\d+\.\d+)/i.test(cells[0])) {
          inBitfieldTable = false;
        }
      }

      // ── 2A. TI Register Summary row: "00h | Configuration Register | ... | 4127 | R/W" ──
      const addr0 = parseHexAddr(cells[0]);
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

      // Layout B (TI / Bosch): Pin Name in col 0, Pin No in col 1 ("A0 | 2 | Digital input | Address pin...")
      if (isPinPage && cells.length >= 3 && /^[A-Za-z][A-Za-z0-9_+\-–/]{0,18}$/.test(cells[0]) && /^\d{1,3}$/.test(cells[1])) {
        const pinNum = Number(cells[1]);
        const name = cells[0];
        const col2 = cells[2] || "";
        // Reject package pinout diagram lines where col 2 is just another pin number (e.g. "SDA | 4 | 7")
        if (pinNum <= 256 && !/^\d+$/.test(col2) && col2.length >= 2 && !/^(?:Table|Figure|Pin|Page|Note|Section)$/i.test(name)) {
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
  }

  const registers = [...registersMap.values()].map((r) => {
    r.fields.sort((a, b) => b.msb - a.msb);
    r.bitWidth = inferBitWidth(r.fields, r.reset);
    return r;
  }).sort((a, b) => {
    const fa = b.fields.length - a.fields.length;
    if (fa !== 0) return fa;
    return a.page - b.page;
  });

  const pins = [...pinsMap.values()].sort((a, b) => {
    if (a.pinNo !== null && b.pinNo !== null) return a.pinNo - b.pinNo;
    if (a.pinNo !== null) return -1;
    if (b.pinNo !== null) return 1;
    return a.name.localeCompare(b.name);
  });

  const pageTexts = pages.map((pg) => ({
    page: pg.page,
    text: (pg.rows || []).map((r) => r.cells.join(" ")).join("\n"),
  }));

  return {
    meta: {
      title: metaOverride.title || detectChipTitle(pages),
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
