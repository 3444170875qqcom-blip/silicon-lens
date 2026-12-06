import * as pdfjsLib from "./vendor/pdf.mjs";
import { reconstructPageLines, buildHardwareIndex, searchDatasheetPages } from "./lib/parser.js";
import {
  encodeBitfields,
  decodeRegisterHex,
  exportCHeader,
  exportRustModule,
  exportCMSIS_SVD,
  exportKiCadPinCSV,
  exportKiCadSymbol,
  exportPinoutMarkdown,
  exportRegistersMarkdown,
  exportLLMContext,
  askBYOK,
} from "./lib/exporter.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.mjs");

const state = {
  index: null,
  activeKey: "",
  cache: new Map(), // key (url or local filename) -> HardwareIndex (up to 5)
  detectedPdfUrl: "",
  activePeriph: "ALL",
  filteredRegs: [],
  filteredPins: [],
  lastSearchHits: [],
  lastHandledLookupTs: 0,
  autoDecodeHex: "",
  autoExpandFirst: false,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2200);
}

function showError(msg) {
  const el = $("statusBanner");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function setProgress(pct, label) {
  $("progressBar").classList.remove("hidden");
  $("progressFill").style.width = `${Math.min(100, Math.max(0, pct))}%`;
  $("progressPct").textContent = `${Math.round(pct)}%`;
  $("progressText").textContent = label;
}

function hideProgress() {
  $("progressBar").classList.add("hidden");
}

function jumpToPage(page) {
  chrome.runtime.sendMessage({ type: "JUMP_TO_PDF_PAGE", page }, (res) => {
    if (res?.ok) {
      showToast(`Jumped to p.${page}`);
    } else {
      showToast(`Reference: p.${page} (open PDF in tab to auto-jump)`);
    }
  });
}

async function copyText(txt, okLabel) {
  await navigator.clipboard.writeText(txt);
  showToast(okLabel);
}

function downloadFile(filename, content) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function activateTab(tabName) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tabName}`));
}

function normalizeTabUrl(url) {
  return (url || "").split("#")[0];
}

function isPdfLikeUrl(url) {
  const clean = normalizeTabUrl(url).split("?")[0].toLowerCase();
  return (clean.startsWith("http://") || clean.startsWith("https://")) && clean.endsWith(".pdf");
}

function renderDocSwitcher() {
  const sel = $("docSwitcher");
  if (!sel) return;
  if (state.cache.size <= 1) {
    sel.classList.add("hidden");
    return;
  }
  sel.textContent = "";
  for (const [k, idx] of state.cache.entries()) {
    const opt = document.createElement("option");
    opt.value = k;
    opt.textContent = idx.meta.title.slice(0, 26);
    if (k === state.activeKey) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.classList.remove("hidden");
}

function activateCachedIndex(key) {
  const cached = state.cache.get(key);
  if (!cached) return false;
  state.index = cached;
  state.activeKey = key;
  state.activePeriph = "ALL";
  renderAll();
  renderDocSwitcher();
  $("dropZone").classList.add("hidden");
  $("workspace").classList.remove("hidden");
  $("tabBanner").classList.add("hidden");
  return true;
}

function updateTabBannerForUrl(rawUrl) {
  const clean = normalizeTabUrl(rawUrl);
  const banner = $("tabBanner");
  if (!isPdfLikeUrl(clean) || clean === state.activeKey) {
    state.detectedPdfUrl = "";
    banner.classList.add("hidden");
    return;
  }
  state.detectedPdfUrl = clean;
  const fname = decodeURIComponent(clean.split("/").pop().split("?")[0] || "datasheet.pdf");
  const isCached = state.cache.has(clean);
  $("tabBannerText").textContent = isCached ? `Cached PDF: ${fname}` : `PDF tab: ${fname}`;
  $("btnBannerAction").textContent = isCached ? "Switch" : "Parse Now";
  banner.classList.remove("hidden");
}

async function parseArrayBuffer(buf, fileName, cacheKey = "") {
  showError("");
  setProgress(5, `Loading ${fileName}…`);
  try {
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
    const total = doc.numPages;
    const pages = [];
    for (let p = 1; p <= total; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      pages.push({ page: p, rows: reconstructPageLines(tc.items) });
      if (p % 10 === 0 || p === total) {
        setProgress(5 + (p / total) * 85, `Parsing page ${p} / ${total}…`);
      }
    }
    setProgress(95, "Extracting registers, pinouts & electrical limits…");
    const built = buildHardwareIndex(pages, { fileName });
    const key = cacheKey || `local:${fileName}`;
    state.cache.set(key, built);
    if (state.cache.size > 5) {
      const oldest = state.cache.keys().next().value;
      if (oldest && oldest !== key) state.cache.delete(oldest);
    }
    activateCachedIndex(key);
    showToast(`Indexed ${total} pages in ${built.meta.parseMs}ms`);
  } catch (err) {
    console.error(err);
    showError(`Failed to parse PDF: ${err.message || err}`);
  } finally {
    hideProgress();
  }
}

async function parsePdfByUrl(rawUrl) {
  const clean = normalizeTabUrl(rawUrl);
  if (state.cache.has(clean)) {
    activateCachedIndex(clean);
    showToast("Switched to cached datasheet");
    return;
  }
  setProgress(3, "Fetching PDF bytes locally from active tab…");
  const resp = await fetch(clean);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} while fetching tab URL`);
  const buf = await resp.arrayBuffer();
  const sig = new TextDecoder().decode(buf.slice(0, 5));
  if (!sig.startsWith("%PDF")) {
    throw new Error("Active tab is not a direct PDF file. Open a vendor PDF link or drop a local PDF.");
  }
  const name = decodeURIComponent(clean.split("/").pop().split("?")[0] || "datasheet.pdf");
  await parseArrayBuffer(buf, name, clean);
}

function renderSniffLinks(links) {
  const box = $("sniffBox");
  const list = $("sniffList");
  list.textContent = "";
  if (!links?.length) {
    box.classList.add("hidden");
    return;
  }
  for (const item of links) {
    const row = document.createElement("div");
    row.className = "sniff-item";
    const lbl = document.createElement("span");
    lbl.className = "sniff-label";
    lbl.textContent = item.label;
    lbl.title = item.url;
    const btn = document.createElement("button");
    btn.className = "btn btn-accent";
    btn.type = "button";
    btn.textContent = "Parse";
    btn.addEventListener("click", async () => {
      box.classList.add("hidden");
      try {
        await parsePdfByUrl(item.url);
      } catch (err) {
        hideProgress();
        showError(`Could not fetch PDF directly (${err.message}). Open the link in a tab and click Parse/Sniff, or download & drop.`);
      }
    });
    row.append(lbl, btn);
    list.appendChild(row);
  }
  box.classList.remove("hidden");
}

async function parseActiveTabPdf() {
  showError("");
  $("sniffBox").classList.add("hidden");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      showError("No active tab URL detected. Drag and drop a local PDF instead.");
      return;
    }
    if (tab.url.startsWith("file://")) {
      showError("Chrome blocks extension fetch on file:// unless allowed. Drop the local PDF file directly into SiliconLens above.");
      return;
    }
    // Direct PDF link -> parse immediately
    if (isPdfLikeUrl(tab.url) || /\/lit\/ds\/symlink\//i.test(tab.url)) {
      await parsePdfByUrl(tab.url);
      return;
    }
    // Otherwise sniff product page (DigiKey / Mouser / TI / ST / LCSC / GitHub) for datasheet PDF links
    setProgress(5, "Scanning current webpage for datasheet PDF links…");
    const res = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "SNIFF_PAGE_DATASHEETS" }, (r) => resolve(r || { ok: false, links: [] }));
    });
    hideProgress();
    if (res.ok && res.links?.length === 1) {
      await parsePdfByUrl(res.links[0].url);
      return;
    }
    if (res.ok && res.links?.length > 1) {
      renderSniffLinks(res.links);
      showToast(`Found ${res.links.length} datasheet links on this page`);
      return;
    }
    // Fallback: maybe URL serves a PDF without .pdf extension
    await parsePdfByUrl(tab.url);
  } catch (err) {
    hideProgress();
    showError(err.message || String(err));
  }
}

function renderAll() {
  const m = state.index.meta;
  $("docTitle").textContent = m.title;
  $("docStats").textContent = `${m.totalPages}p · ${m.registerCount} regs (${m.bitfieldRegisterCount} w/ bitfields) · ${m.pinCount} pins · ${m.specCount} specs · ${m.parseMs}ms`;
  $("cntRegs").textContent = String(m.registerCount);
  $("cntPins").textContent = String(m.pinCount);
  $("cntSpecs").textContent = String(m.specCount);
  renderRegisters();
  renderPeriphChips();
  renderPins();
  renderSpecs();
}

function renderRegisters() {
  const q = $("regSearch").value.trim().toLowerCase();
  const bfOnly = $("chkBitfieldsOnly").checked;
  const regs = (state.index?.registers || []).filter((r) => {
    if (bfOnly && (!r.fields || !r.fields.length)) return false;
    if (!q) return true;
    return `${r.peripheral} ${r.name} ${r.offset} ${r.description}`.toLowerCase().includes(q);
  });
  state.filteredRegs = regs;
  $("regSelectionNote").textContent = `Showing ${Math.min(regs.length, 80)} / ${regs.length}`;

  const container = $("regList");
  container.textContent = "";
  if (!regs.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No registers matched. Some overview datasheets omit register maps (try the Technical Reference Manual PDF).";
    container.appendChild(empty);
    return;
  }

  for (const r of regs.slice(0, 80)) {
    const card = document.createElement("div");
    card.className = "card";

    const head = document.createElement("div");
    head.className = "card-head";

    const titleWrap = document.createElement("div");
    const title = document.createElement("span");
    title.className = "card-title";
    title.textContent = r.peripheral ? `${r.peripheral}:${r.name}` : r.name;
    titleWrap.appendChild(title);
    if (r.offset) {
      const off = document.createElement("span");
      off.className = "offset-tag";
      off.textContent = `  ${r.offset}`;
      titleWrap.appendChild(off);
    }

    const pBtn = document.createElement("button");
    pBtn.className = "page-btn";
    pBtn.type = "button";
    pBtn.textContent = `p.${r.page}`;
    pBtn.addEventListener("click", () => jumpToPage(r.page));

    head.appendChild(titleWrap);
    head.appendChild(pBtn);
    card.appendChild(head);

    if (r.description) {
      const desc = document.createElement("div");
      desc.className = "card-desc";
      desc.textContent = r.description;
      card.appendChild(desc);
    }

    if (r.fields?.length) {
      const expBtn = document.createElement("button");
      expBtn.className = "expand-btn";
      expBtn.type = "button";
      expBtn.textContent = `▸ ${r.fields.length} bitfields · ${r.bitWidth || 32}-bit Calculator`;

      const calcWrap = document.createElement("div");
      calcWrap.className = "calc-wrap hidden";

      // Per-register interactive bitfield state
      const fieldValues = {};
      if (r.reset && /^0x[0-9a-f]+$/i.test(r.reset)) {
        const initDec = decodeRegisterHex(r, r.reset);
        if (initDec) Object.assign(fieldValues, initDec);
      }

      // Reverse hex decoder row (paste oscilloscope / logic analyzer reading like 0x4127)
      const decRow = document.createElement("div");
      decRow.className = "calc-decode-row";
      const decInput = document.createElement("input");
      decInput.className = "input mono";
      decInput.type = "text";
      decInput.placeholder = r.reset ? `Decode hex (e.g. ${r.reset})…` : "Decode hex (e.g. 0x4127)…";
      const decBtn = document.createElement("button");
      decBtn.className = "btn btn-ghost";
      decBtn.type = "button";
      decBtn.textContent = "Decode";
      const rstBtn = document.createElement("button");
      rstBtn.className = "btn btn-ghost";
      rstBtn.type = "button";
      rstBtn.textContent = "Clear";
      decRow.append(decInput, decBtn, rstBtn);
      calcWrap.appendChild(decRow);

      // Live Hex / Binary / C assignment output bar
      const outBox = document.createElement("div");
      outBox.className = "calc-out";
      const hexRow = document.createElement("div");
      hexRow.className = "calc-hex-row";
      const hexEl = document.createElement("span");
      hexEl.className = "calc-hex";
      const copyCBtn = document.createElement("button");
      copyCBtn.className = "btn btn-accent";
      copyCBtn.type = "button";
      copyCBtn.textContent = "Copy C";
      hexRow.append(hexEl, copyCBtn);
      const binEl = document.createElement("div");
      binEl.className = "calc-bin";
      const cEl = document.createElement("div");
      cEl.className = "calc-c";
      outBox.append(hexRow, binEl, cEl);
      calcWrap.appendChild(outBox);

      const tbl = document.createElement("table");
      tbl.className = "bf-table";
      const thead = document.createElement("thead");
      thead.innerHTML = "<tr><th>Bits</th><th>Field</th><th>Value</th><th>Acc</th></tr>";
      tbl.appendChild(thead);
      const tbody = document.createElement("tbody");

      const ctrlMap = new Map();
      let lastEncoded = null;

      const refreshCalc = () => {
        lastEncoded = encodeBitfields(r, fieldValues);
        hexEl.textContent = `${lastEncoded.hex} (${lastEncoded.width}b)`;
        binEl.textContent = `BIN ${lastEncoded.bin}`;
        cEl.textContent = lastEncoded.cExpr;
        for (const f of r.fields) {
          const ctrl = ctrlMap.get(f.name);
          const v = Number(fieldValues[f.name] || 0);
          if (!ctrl) continue;
          if (f.width === 1) {
            ctrl.textContent = v ? "1" : "0";
            ctrl.classList.toggle("on", Boolean(v));
          } else {
            ctrl.value = String(v);
          }
        }
      };

      for (const f of r.fields) {
        const tr = document.createElement("tr");
        const tdBits = document.createElement("td");
        tdBits.textContent = f.bits;
        const tdName = document.createElement("td");
        tdName.textContent = f.name;
        tdName.title = f.description || f.name;

        const tdVal = document.createElement("td");
        if (f.width === 1) {
          const tog = document.createElement("button");
          tog.type = "button";
          tog.className = "bf-toggle";
          tog.addEventListener("click", () => {
            fieldValues[f.name] = fieldValues[f.name] ? 0 : 1;
            refreshCalc();
          });
          ctrlMap.set(f.name, tog);
          tdVal.appendChild(tog);
        } else {
          const maxV = Math.min(2147483647, (1 << Math.min(f.width, 30)) - 1);
          const inp = document.createElement("input");
          inp.type = "number";
          inp.min = "0";
          inp.max = String(maxV);
          inp.className = "bf-ctrl";
          inp.title = `0..${maxV} (${f.width} bits)`;
          inp.addEventListener("input", () => {
            const n = Math.max(0, Math.min(maxV, Number(inp.value) || 0));
            fieldValues[f.name] = n;
            refreshCalc();
          });
          ctrlMap.set(f.name, inp);
          tdVal.appendChild(inp);
        }

        const tdAcc = document.createElement("td");
        tdAcc.textContent = f.access || "-";
        tr.append(tdBits, tdName, tdVal, tdAcc);
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      calcWrap.appendChild(tbl);

      const applyDecode = () => {
        const dec = decodeRegisterHex(r, decInput.value);
        if (!dec) {
          showToast("Invalid hex/dec value");
          return;
        }
        Object.assign(fieldValues, dec);
        refreshCalc();
        showToast(`Decoded ${decInput.value.trim()} into ${r.fields.length} bitfields`);
      };
      decBtn.addEventListener("click", applyDecode);
      decInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") applyDecode();
      });
      rstBtn.addEventListener("click", () => {
        for (const f of r.fields) fieldValues[f.name] = 0;
        decInput.value = "";
        refreshCalc();
      });
      copyCBtn.addEventListener("click", () => {
        if (lastEncoded) copyText(lastEncoded.cExpr, "Copied C bitfield expression");
      });

      refreshCalc();

      const shouldAutoExpand = state.autoExpandFirst && container.children.length === 0;
      if (shouldAutoExpand) {
        calcWrap.classList.remove("hidden");
        expBtn.textContent = `▾ ${r.fields.length} bitfields · ${r.bitWidth || 32}-bit Calculator`;
        if (state.autoDecodeHex) {
          decInput.value = state.autoDecodeHex;
          const dec = decodeRegisterHex(r, state.autoDecodeHex);
          if (dec) {
            Object.assign(fieldValues, dec);
            refreshCalc();
          }
          state.autoDecodeHex = "";
        }
        state.autoExpandFirst = false;
      }

      expBtn.addEventListener("click", () => {
        const hidden = calcWrap.classList.toggle("hidden");
        expBtn.textContent = `${hidden ? "▸" : "▾"} ${r.fields.length} bitfields · ${r.bitWidth || 32}-bit Calculator`;
      });

      card.appendChild(expBtn);
      card.appendChild(calcWrap);
    }

    container.appendChild(card);
  }
}

function renderPeriphChips() {
  const counts = new Map();
  for (const p of state.index?.pins || []) {
    for (const t of p.tags || []) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  const wrap = $("periphChips");
  wrap.textContent = "";
  const tags = ["ALL", ...[...counts.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0])];
  for (const tag of tags) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chip${state.activePeriph === tag ? " active" : ""}`;
    btn.textContent = tag === "ALL" ? `ALL (${state.index?.pins?.length || 0})` : `${tag} (${counts.get(tag)})`;
    btn.addEventListener("click", () => {
      state.activePeriph = tag;
      renderPeriphChips();
      renderPins();
    });
    wrap.appendChild(btn);
  }
}

function renderPins() {
  const q = $("pinSearch").value.trim().toLowerCase();
  const pins = (state.index?.pins || []).filter((p) => {
    if (state.activePeriph !== "ALL" && !(p.tags || []).includes(state.activePeriph)) return false;
    if (!q) return true;
    return `${p.pinNo ?? ""} ${p.name} ${p.type} ${p.functions} ${(p.tags || []).join(" ")}`.toLowerCase().includes(q);
  });
  state.filteredPins = pins;
  $("pinMatchNote").textContent = `${pins.length} pins matched`;

  const container = $("pinList");
  container.textContent = "";
  for (const p of pins.slice(0, 120)) {
    const card = document.createElement("div");
    card.className = "card";

    const head = document.createElement("div");
    head.className = "card-head";

    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = `${p.pinNo !== null ? "#" + p.pinNo + " " : ""}${p.name}`;

    const pBtn = document.createElement("button");
    pBtn.className = "page-btn";
    pBtn.type = "button";
    pBtn.textContent = `p.${p.page}`;
    pBtn.addEventListener("click", () => jumpToPage(p.page));

    head.appendChild(title);
    head.appendChild(pBtn);
    card.appendChild(head);

    if (p.functions) {
      const desc = document.createElement("div");
      desc.className = "card-desc";
      desc.textContent = p.functions;
      card.appendChild(desc);
    }

    if (p.tags?.length) {
      const tagRow = document.createElement("div");
      tagRow.className = "card-tags";
      for (const t of p.tags) {
        const sp = document.createElement("span");
        sp.className = "mini-tag";
        sp.textContent = t;
        tagRow.appendChild(sp);
      }
      card.appendChild(tagRow);
    }
    container.appendChild(card);
  }
}

function renderSpecs() {
  const q = $("specSearch").value.trim().toLowerCase();
  const specs = (state.index?.specs || []).filter((s) => {
    if (!q) return true;
    return `${s.parameter} ${s.value} ${s.category}`.toLowerCase().includes(q);
  });
  const container = $("specList");
  container.textContent = "";
  for (const s of specs) {
    const card = document.createElement("div");
    card.className = "card";

    const head = document.createElement("div");
    head.className = "card-head";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = s.parameter;

    const pBtn = document.createElement("button");
    pBtn.className = "page-btn";
    pBtn.type = "button";
    pBtn.textContent = `p.${s.page}`;
    pBtn.addEventListener("click", () => jumpToPage(s.page));

    head.appendChild(title);
    head.appendChild(pBtn);
    card.appendChild(head);

    const desc = document.createElement("div");
    desc.className = "card-desc mono";
    desc.textContent = s.value;
    card.appendChild(desc);
    container.appendChild(card);
  }
}

function runFullSearch() {
  const q = $("fullSearch").value.trim();
  const hits = searchDatasheetPages(state.index, q, 25);
  state.lastSearchHits = hits;
  const container = $("searchResults");
  container.textContent = "";
  if (!hits.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = q ? "No matching pages found." : "Type keywords or hex offsets to search across all pages.";
    container.appendChild(empty);
    return;
  }
  for (const h of hits) {
    const card = document.createElement("div");
    card.className = "card";
    const head = document.createElement("div");
    head.className = "card-head";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = `Page ${h.page} (${h.score} matches)`;
    const pBtn = document.createElement("button");
    pBtn.className = "page-btn";
    pBtn.type = "button";
    pBtn.textContent = `Jump p.${h.page}`;
    pBtn.addEventListener("click", () => jumpToPage(h.page));
    head.appendChild(title);
    head.appendChild(pBtn);
    card.appendChild(head);

    const desc = document.createElement("div");
    desc.className = "card-desc";
    desc.textContent = h.snippet;
    card.appendChild(desc);
    container.appendChild(card);
  }
}

// ── Context Menu Right-Click Lookup & Auto Tab Detection ──
function handleContextLookup(rawText, ts = Date.now()) {
  if (ts && ts <= state.lastHandledLookupTs) return;
  state.lastHandledLookupTs = ts || Date.now();
  const sel = (rawText || "").trim();
  if (!sel) return;

  if (!state.index) {
    showError(`Selection "${sel}" received. Open or parse a datasheet PDF first, then right-click again to decode.`);
    return;
  }
  showError("");

  // Case 1: Hex register reading (e.g. 0x4127, 0x57, 4127h)
  const mHex = sel.match(/^(?:0x[0-9a-fA-F]{1,8}|[0-9a-fA-F]{2,8}h)$/i);
  if (mHex) {
    const normHex = sel.toLowerCase().endsWith("h") ? "0x" + sel.slice(0, -1) : sel;
    // Check if it matches a register offset first; if not (or >0xff), decode in bitfield calculator
    const byOffset = (state.index.registers || []).filter((r) => r.offset === normHex.toLowerCase());
    if (byOffset.length && parseInt(normHex, 16) <= 0xff && byOffset.some((r) => r.fields.length)) {
      activateTab("registers");
      $("regSearch").value = normHex;
      $("chkBitfieldsOnly").checked = false;
      state.autoExpandFirst = true;
      state.autoDecodeHex = "";
      renderRegisters();
      showToast(`Matched register offset ${normHex}`);
      return;
    }
    activateTab("registers");
    $("regSearch").value = "";
    $("chkBitfieldsOnly").checked = true;
    state.autoExpandFirst = true;
    state.autoDecodeHex = normHex;
    renderRegisters();
    showToast(`Decoded ${normHex} in top bitfield calculator`);
    return;
  }

  // Case 2: Matches register name/peripheral
  const qLow = sel.toLowerCase();
  const regHits = (state.index.registers || []).filter((r) =>
    `${r.peripheral} ${r.name} ${r.offset}`.toLowerCase().includes(qLow)
  );
  if (regHits.length) {
    activateTab("registers");
    $("regSearch").value = sel;
    $("chkBitfieldsOnly").checked = false;
    state.autoExpandFirst = true;
    state.autoDecodeHex = "";
    renderRegisters();
    showToast(`Found ${regHits.length} register(s) matching "${sel}"`);
    return;
  }

  // Case 3: Matches pin name or peripheral
  const pinHits = (state.index.pins || []).filter((p) =>
    `${p.name} ${p.functions} ${(p.tags || []).join(" ")}`.toLowerCase().includes(qLow)
  );
  if (pinHits.length) {
    activateTab("pins");
    state.activePeriph = "ALL";
    $("pinSearch").value = sel;
    renderPeriphChips();
    renderPins();
    showToast(`Found ${pinHits.length} pin(s) matching "${sel}"`);
    return;
  }

  // Case 4: Full-text search fallback
  activateTab("search");
  $("fullSearch").value = sel;
  runFullSearch();
  showToast(`Searched full datasheet for "${sel}"`);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "ACTIVE_TAB_CHANGED") {
    updateTabBannerForUrl(msg.url);
  } else if (msg?.type === "CONTEXT_LOOKUP") {
    handleContextLookup(msg.text, msg.ts);
  }
});

// On panel open: check active tab for PDF + consume any pending right-click lookup
chrome.tabs?.query({ active: true, currentWindow: true }, (tabs) => {
  if (tabs?.[0]?.url) updateTabBannerForUrl(tabs[0].url);
});
chrome.storage?.session?.get(["sl_pending_lookup"], (res) => {
  const pending = res?.sl_pending_lookup;
  if (pending && Date.now() - (pending.ts || 0) < 15000) {
    handleContextLookup(pending.text, pending.ts);
    chrome.storage.session.remove("sl_pending_lookup");
  }
});

// ── Event Wiring ──
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

$("btnBannerAction").addEventListener("click", async () => {
  if (!state.detectedPdfUrl) return;
  try {
    await parsePdfByUrl(state.detectedPdfUrl);
  } catch (err) {
    hideProgress();
    showError(err.message || String(err));
  }
});

$("docSwitcher").addEventListener("change", (e) => {
  if (e.target.value) activateCachedIndex(e.target.value);
});

$("btnParseTab").addEventListener("click", parseActiveTabPdf);

$("fileInput").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (f) await parseArrayBuffer(await f.arrayBuffer(), f.name);
});

const dz = $("dropZone");
dz.addEventListener("dragover", (e) => {
  e.preventDefault();
  dz.classList.add("dragover");
});
dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
dz.addEventListener("drop", async (e) => {
  e.preventDefault();
  dz.classList.remove("dragover");
  const f = e.dataTransfer?.files?.[0];
  if (f) await parseArrayBuffer(await f.arrayBuffer(), f.name);
});

$("regSearch").addEventListener("input", renderRegisters);
$("chkBitfieldsOnly").addEventListener("change", renderRegisters);
$("pinSearch").addEventListener("input", renderPins);
$("specSearch").addEventListener("input", renderSpecs);
$("btnRunSearch").addEventListener("click", runFullSearch);
$("fullSearch").addEventListener("keydown", (e) => {
  if (e.key === "Enter") runFullSearch();
});

$("btnExportC").addEventListener("click", () => {
  if (!state.index) return;
  const content = exportCHeader(state.index, state.filteredRegs);
  const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
  downloadFile(`${base}_regs.h`, content);
  showToast(`Exported ${Math.min(state.filteredRegs.length, 120)} registers to .h`);
});

$("btnExportRust")?.addEventListener("click", () => {
  if (!state.index) return;
  const content = exportRustModule(state.index, state.filteredRegs);
  const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
  downloadFile(`${base}_regs.rs`, content);
  showToast(`Exported ${Math.min(state.filteredRegs.length, 120)} registers to Rust no_std (.rs)`);
});

$("btnExportSVD").addEventListener("click", () => {
  if (!state.index) return;
  const content = exportCMSIS_SVD(state.index, state.filteredRegs);
  const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
  downloadFile(`${base}.svd`, content);
  showToast(`Exported CMSIS-SVD (.svd) for Cortex-Debug / svd2rust`);
});

$("btnCopyRegMd").addEventListener("click", () => {
  if (!state.index) return;
  copyText(exportRegistersMarkdown(state.index, state.filteredRegs), "Copied Register Markdown");
});

$("btnExportKiCadSym").addEventListener("click", () => {
  if (!state.index) return;
  const sym = exportKiCadSymbol(state.index, state.filteredPins);
  const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
  downloadFile(`${base}.kicad_sym`, sym);
  showToast(`Exported ${state.filteredPins.length}-pin KiCad 7/8 symbol (.kicad_sym)`);
});

$("btnExportKiCad").addEventListener("click", () => {
  if (!state.index) return;
  const csv = exportKiCadPinCSV(state.index, state.filteredPins);
  const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
  downloadFile(`${base}_kicad_pins.csv`, csv);
  showToast(`Exported ${state.filteredPins.length} pins to KiCad/Excel CSV`);
});

$("btnCloseSniff").addEventListener("click", () => {
  $("sniffBox").classList.add("hidden");
});

$("btnCopyPinMd").addEventListener("click", () => {
  if (!state.index) return;
  copyText(exportPinoutMarkdown(state.index, state.filteredPins), "Copied Pinout Markdown");
});

$("btnCopyContext").addEventListener("click", () => {
  if (!state.index) return;
  const q = $("fullSearch").value.trim();
  const hits = q ? searchDatasheetPages(state.index, q, 5) : state.lastSearchHits;
  copyText(exportLLMContext(state.index, q, hits), "Copied clean AI Context for Cursor / Claude");
});

$("btnToggleByok").addEventListener("click", () => {
  $("byokBox").classList.toggle("hidden");
});

chrome.storage?.local?.get(["sl_byok"], (res) => {
  const cfg = res?.sl_byok || {};
  if (cfg.baseUrl) $("byokUrl").value = cfg.baseUrl;
  if (cfg.model) $("byokModel").value = cfg.model;
  if (cfg.apiKey) $("byokKey").value = cfg.apiKey;
});

$("btnSaveByok").addEventListener("click", () => {
  const cfg = {
    baseUrl: $("byokUrl").value.trim(),
    model: $("byokModel").value.trim(),
    apiKey: $("byokKey").value.trim(),
  };
  chrome.storage?.local?.set({ sl_byok: cfg }, () => showToast("BYOK config saved locally"));
});

$("btnAskByok").addEventListener("click", async () => {
  if (!state.index) return;
  const q = $("fullSearch").value.trim();
  if (!q) {
    showToast("Enter a hardware question in the search box first");
    return;
  }
  const ans = $("byokAnswer");
  ans.classList.remove("hidden");
  ans.textContent = "Querying your BYOK endpoint with local datasheet context…";
  try {
    const hits = searchDatasheetPages(state.index, q, 6);
    const contextText = exportLLMContext(state.index, q, hits);
    const reply = await askBYOK({
      baseUrl: $("byokUrl").value.trim(),
      apiKey: $("byokKey").value.trim(),
      model: $("byokModel").value.trim(),
      contextText,
      question: q,
    });
    ans.textContent = reply || "(Empty response)";
  } catch (err) {
    ans.textContent = `Error: ${err.message || err}`;
  }
});
