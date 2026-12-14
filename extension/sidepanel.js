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
  registerExportPlan,
} from "./lib/exporter.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.mjs");

const state = {
  index: null,
  activeKey: "",
  cache: new Map(),
  loading: false,
  activePeriph: "ALL",
  filteredRegs: [],
  filteredPins: [],
  lastHandledLookupTs: 0,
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
  const { sourceTabId, sourceUrl } = state.index;
  if (!sourceUrl) return showToast(`Local PDF: jump to page p.${page} in your PDF viewer`);
  if (sourceTabId === null) return showToast(`Open the source PDF in a tab and go to p.${page}`);
  chrome.runtime.sendMessage({ type: "JUMP_TO_PDF_PAGE", page, sourceTabId, sourceUrl }, response => {
    const error = chrome.runtime.lastError;
    if (error || !response?.ok) {
      showError(`Cannot jump to p.${page}: ${error?.message || response?.reason || "No response"}`);
    } else {
      showToast(`Jumped to p.${page}`);
    }
  });
}

async function copyText(txt, okLabel) {
  try {
    await navigator.clipboard.writeText(txt);
    showToast(okLabel);
  } catch (err) {
    showError("Clipboard write failed: " + err.message);
  }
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

function clearPendingDecode() {
  $("pendingHex").value = "";
  $("pendingDecode").classList.add("hidden");
}

function activateCachedIndex(key) {
  const cached = state.cache.get(key);
  if (!cached) return;
  state.cache.delete(key);
  state.cache.set(key, cached);
  state.index = cached;
  state.activeKey = key;
  state.activePeriph = "ALL";
  for (const id of ["regSearch", "pinSearch", "specSearch", "fullSearch"]) $(id).value = "";
  $("chkBitfieldsOnly").checked = false;
  $("searchResults").replaceChildren();
  $("sniffList").replaceChildren();
  $("sniffBox").classList.add("hidden");
  $("toast").classList.add("hidden");
  $("toast").textContent = "";
  showError("");
  clearPendingDecode();
  renderAll();
  renderDocSwitcher();
  $("dropZone").classList.add("hidden");
  $("workspace").classList.remove("hidden");
}

async function parseArrayBuffer(buf, fileName, sourceUrl = "", sourceTabId = null) {
  const started = performance.now();
  setProgress(5, `Loading ${fileName}…`);
  const data = new Uint8Array(buf);
  const loadingTask = pdfjsLib.getDocument({ data, isEvalSupported: false, verbosity: 0 });
  let pdfDoc;
  let built;
  try {
    pdfDoc = await loadingTask.promise;
    const total = pdfDoc.numPages;
    const pages = [];
    for (let pageNo = 1; pageNo <= total; pageNo++) {
      const page = await pdfDoc.getPage(pageNo);
      const content = await page.getTextContent();
      pages.push({ page: pageNo, rows: reconstructPageLines(content.items) });
      if (pageNo % 10 === 0 || pageNo === total) {
        setProgress(5 + (pageNo / total) * 85, `Parsing page ${pageNo} / ${total}…`);
      }
    }
    setProgress(95, "Extracting registers, pinouts & electrical limits…");
    built = buildHardwareIndex(pages, { fileName });
  } finally {
    if (pdfDoc) await pdfDoc.destroy();
    else await loadingTask.destroy();
  }
  built.meta.parseMs = Math.round(performance.now() - started);
  built.sourceTabId = sourceTabId;
  built.sourceUrl = sourceUrl;
  const key = sourceUrl || `local:${crypto.randomUUID()}`;
  state.cache.set(key, built);
  if (state.cache.size > 5) state.cache.delete(state.cache.keys().next().value);
  activateCachedIndex(key);
  showToast(`Parsed ${built.meta.totalPages} pages end-to-end in ${built.meta.parseMs} ms`);
}

async function loadDocument(readBytes, fileName, sourceUrl, sourceTabId) {
  if (state.loading) return;
  state.loading = true;
  showError("");
  let stage = sourceUrl ? "PDF fetch failed" : "Local file read failed";
  try {
    const buf = await readBytes();
    if (!new TextDecoder().decode(buf.slice(0, 5)).startsWith("%PDF-")) {
      showError(sourceUrl ? "Non-PDF response. Open the direct PDF or drop a local file." : "Not a PDF file.");
      return;
    }
    stage = "PDF parse failed";
    await parseArrayBuffer(buf, fileName, sourceUrl, sourceTabId);
  } catch (err) {
    showError(`${stage}: ${err.message}`);
  } finally {
    state.loading = false;
    hideProgress();
  }
}

async function parsePdfByUrl(rawUrl, sourceTabId = null) {
  if (state.loading) return;
  let url;
  let name;
  try {
    url = new URL(rawUrl);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Expected an HTTP(S) PDF link without credentials");
    url.hash = "";
    name = decodeURIComponent(url.pathname.split("/").pop() || "datasheet.pdf");
  } catch (err) {
    showError(`Invalid PDF URL or filename encoding: ${err.message}`);
    return;
  }
  const clean = url.href;
  if (state.cache.has(clean)) {
    if (sourceTabId !== null) state.cache.get(clean).sourceTabId = sourceTabId;
    activateCachedIndex(clean);
    showToast("Switched to cached datasheet");
    return;
  }
  const origin = url.origin + "/*";
  try {
    if (!await chrome.permissions.request({ origins: [origin] })) {
      showError("授权已取消，请使用 Open PDF 或直接拖拽本地文件");
      return;
    }
  } catch (err) {
    showError(`PDF permission request failed: ${err.message}. Use Open PDF or drop a local file.`);
    return;
  }
  await loadDocument(async () => {
    setProgress(3, "Downloading PDF from the selected site…");
    const response = await fetch(clean, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.arrayBuffer();
  }, name, clean, sourceTabId);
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
    lbl.textContent = `${new URL(item.url).host} · ${item.label}`;
    lbl.title = item.url;
    const btn = document.createElement("button");
    btn.className = "btn btn-accent";
    btn.type = "button";
    btn.textContent = "Parse";
    btn.addEventListener("click", async () => {
      box.classList.add("hidden");
      await parsePdfByUrl(item.url);
    });
    row.append(lbl, btn);
    list.appendChild(row);
  }
  box.classList.remove("hidden");
}

async function parseActiveTabPdf() {
  if (state.loading) return;
  showError("");
  $("sniffBox").classList.add("hidden");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      showError("Tab access unavailable. Click the extension icon on this tab, or use Open PDF.");
      return;
    }
    if (tab.url.startsWith("file://")) {
      showError("Chrome blocks extension fetch on file:// unless allowed. Drop the local PDF file directly into SiliconLens above.");
      return;
    }
    // Direct PDF link -> parse immediately
    if (isPdfLikeUrl(tab.url)) {
      await parsePdfByUrl(tab.url, tab.id);
      return;
    }
    // Otherwise sniff product page (DigiKey / Mouser / TI / ST / LCSC / GitHub) for datasheet PDF links
    setProgress(5, "Scanning current webpage for datasheet PDF links…");
    const res = await chrome.runtime.sendMessage({ type: "SNIFF_PAGE_DATASHEETS", tabId: tab.id });
    if (!res?.ok) throw new Error(res?.reason || "No response from background");
    if (!res.links.length) return showError("No datasheet links found. Open a PDF or drop a local file.");
    renderSniffLinks(res.links);
    showToast(`Found ${res.links.length} datasheet link(s). Select a PDF to parse.`);
  } catch (err) {
    showError("Sniff failed: " + err.message);
  } finally {
    hideProgress();
  }
}

function renderAll() {
  const m = state.index.meta;
  $("docTitle").textContent = m.title;
  $("docStats").textContent = `${m.totalPages}p · ${m.registerCount} regs (${m.bitfieldRegisterCount} w/ bitfields) · ${m.pinCount} pins · ${m.specCount} specs · ${m.parseMs} ms end-to-end`;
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
  const report = regs.length ? registerExportPlan(state.index, regs).report : "0 matching items to export";
  $("regSelectionNote").textContent = `Showing ${Math.min(regs.length, 80)} / ${regs.length} · ${report}`;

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
      let baseValue = 0;
      if (r.reset && /^0x[0-9a-f]+$/i.test(r.reset)) {
        const initDec = decodeRegisterHex(r, r.reset);
        if (initDec) {
          baseValue = r.reset;
          Object.assign(fieldValues, initDec);
        }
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
        lastEncoded = encodeBitfields(r, fieldValues, baseValue);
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
          const maxV = 2 ** f.width - 1;
          const inp = document.createElement("input");
          inp.type = "number";
          inp.min = "0";
          inp.max = String(maxV);
          inp.className = "bf-ctrl";
          inp.title = `0..${maxV} (${f.width} bits)`;
          inp.addEventListener("input", () => {
            const n = Math.max(0, Math.min(maxV, Math.trunc(Number(inp.value)) || 0));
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
          showToast(`Invalid value for ${r.bitWidth || 32}-bit register`);
          return;
        }
        baseValue = decInput.value;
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
        baseValue = 0;
        decInput.value = "";
        refreshCalc();
      });
      copyCBtn.addEventListener("click", () => {
        if (lastEncoded) copyText(lastEncoded.cExpr, "Copied C bitfield expression");
      });

      refreshCalc();

      const decodePending = () => {
        decInput.value = $("pendingHex").value;
        clearPendingDecode();
        applyDecode();
      };

      expBtn.addEventListener("click", () => {
        const hidden = calcWrap.classList.toggle("hidden");
        if (!hidden && $("pendingHex").value) decodePending();
        expBtn.textContent = `${hidden ? "▸" : "▾"} ${r.fields.length} bitfields · ${r.bitWidth || 32}-bit Calculator`;
      });

      if (regs.length === 1 && $("pendingHex").value && state.index.meta.bitfieldRegisterCount === 1) expBtn.click();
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
  $("pinMatchNote").textContent = `Showing ${Math.min(120, pins.length)} / ${pins.length} pins`;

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

// ── Context Menu Right-Click Lookup ──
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

  clearPendingDecode();
  // Case 1: Hex register reading (e.g. 0x4127, 0x57, 4127h)
  const mHex = sel.match(/^(?:0x[0-9a-fA-F]{1,8}|[0-9a-fA-F]{2,8}h)$/i);
  if (mHex) {
    const normHex = sel.toLowerCase().endsWith("h") ? "0x" + sel.slice(0, -1) : sel;
    const candidates = state.index.registers.filter(reg => reg.fields.length);
    if (!candidates.length) return showToast("No bitfield registers in current datasheet");
    activateTab("registers");
    $("regSearch").value = "";
    $("chkBitfieldsOnly").checked = true;
    $("pendingHex").value = normHex;
    $("pendingDecode").classList.remove("hidden");
    renderRegisters();
    if (candidates.length > 1) showToast(`Choose a register calculator to decode ${normHex}`);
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
  if (msg?.type === "CONTEXT_LOOKUP") {
    handleContextLookup(msg.text, msg.ts);
    chrome.storage.session.remove("sl_pending_lookup").catch(err => showError(err.message));
  }
});

chrome.storage.session.get("sl_pending_lookup").then(({ sl_pending_lookup: pending }) => {
  if (!pending) return;
  if (Date.now() - pending.ts < 15000) handleContextLookup(pending.text, pending.ts);
  return chrome.storage.session.remove("sl_pending_lookup");
}).catch(err => showError("Selection handoff failed: " + err.message));

// ── Event Wiring ──
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

$("docSwitcher").addEventListener("change", (e) => {
  if (e.target.value) activateCachedIndex(e.target.value);
});

$("btnParseTab").addEventListener("click", parseActiveTabPdf);

$("fileInput").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (f) await loadDocument(() => f.arrayBuffer(), f.name);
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
  if (f) await loadDocument(() => f.arrayBuffer(), f.name);
});

$("cancelDecode").addEventListener("click", clearPendingDecode);
$("regSearch").addEventListener("input", renderRegisters);
$("chkBitfieldsOnly").addEventListener("change", renderRegisters);
$("pinSearch").addEventListener("input", renderPins);
$("specSearch").addEventListener("input", renderSpecs);
$("btnRunSearch").addEventListener("click", runFullSearch);
$("fullSearch").addEventListener("keydown", (e) => {
  if (e.key === "Enter") runFullSearch();
});

function bindExport(buttonId, collection, writer, suffix) {
  $(buttonId).addEventListener("click", () => {
    if (!state.index) return;
    const items = state[collection];
    if (!items.length) return showToast("0 matching items to export");
    showError("");
    try {
      const content = writer(state.index, items);
      if (!suffix) return copyText(content, `Copied ${items.length} items as Markdown`);
      const base = (state.index.meta.title || "datasheet").replace(/[^a-zA-Z0-9_-]+/g, "_").toLowerCase().slice(0, 28);
      const draft = suffix === ".svd" && content.includes("unknown baseAddress");
      downloadFile(`${base}${draft ? ".draft" : ""}${suffix}`, content);
      if (draft) showError("SVD draft: unknown baseAddress. Supply missing peripheral bases before import.");
      showToast(collection === "filteredRegs" ? registerExportPlan(state.index, items).report : `Exported ${suffix}`);
    } catch (err) {
      showError(`Export failed: ${err.message}`);
    }
  });
}

bindExport("btnExportC", "filteredRegs", exportCHeader, "_regs.h");
bindExport("btnExportRust", "filteredRegs", exportRustModule, "_regs.rs");
bindExport("btnExportSVD", "filteredRegs", exportCMSIS_SVD, ".svd");
bindExport("btnCopyRegMd", "filteredRegs", exportRegistersMarkdown);
bindExport("btnExportKiCadSym", "filteredPins", exportKiCadSymbol, ".kicad_sym");
bindExport("btnExportKiCad", "filteredPins", exportKiCadPinCSV, "_kicad_pins.csv");
bindExport("btnCopyPinMd", "filteredPins", exportPinoutMarkdown);

$("btnCloseSniff").addEventListener("click", () => {
  $("sniffBox").classList.add("hidden");
});

$("btnCopyContext").addEventListener("click", () => {
  if (!state.index) return;
  const q = $("fullSearch").value.trim();
  const hits = q ? searchDatasheetPages(state.index, q, 5) : [];
  copyText(exportLLMContext(state.index, q, hits), "Copied clean AI Context for Cursor / Claude");
});
