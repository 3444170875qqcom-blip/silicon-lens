const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require("playwright");

async function checkDownloadBoundary(panel, requests) {
  await panel.evaluate(async () => {
    const tab = await chrome.tabs.getCurrent();
    window.testSource = { id: tab.id, url: "https://pdf.example/denied.pdf?part=1#page=4" };
    window.requestedOrigins = [];
    chrome.tabs.query = async () => [window.testSource];
    chrome.permissions.request = async ({ origins }) => {
      window.requestedOrigins.push(origins);
      return !window.testSource.url.includes("denied");
    };
  });
  const parse = async (file, message) => {
    await panel.evaluate(file => window.testSource.url = "https://pdf.example/" + file, file);
    await panel.click("#btnParseTab");
    await panel.waitForFunction(text => document.querySelector("#statusBanner").textContent.includes(text), message);
    await panel.waitForSelector("#progressBar", { state: "hidden" });
  };
  await parse("denied.pdf?part=1#page=4", "授权已取消，请使用 Open PDF 或直接拖拽本地文件");
  await parse("bad%ZZ.pdf", "Invalid PDF URL or filename encoding");
  await parse("product.html", "Sniff failed");
  assert.deepEqual(requests, []);
  assert.deepEqual(await panel.evaluate(() => window.requestedOrigins), [["https://pdf.example/*"]]);
  await panel.route("https://pdf.example/**", route => {
    const request = route.request();
    requests.push(request.url());
    assert.equal(request.method(), "GET");
    assert.equal(request.postData(), null);
    assert.equal(request.headers().referer, undefined);
    const headers = { "access-control-allow-origin": "*" };
    if (request.url().endsWith("/not.pdf")) return route.fulfill({ headers, contentType: "text/html", body: "<html></html>" });
    if (request.url().endsWith("/missing.pdf")) return route.fulfill({ headers, status: 404, body: "Not found" });
    return route.fulfill({ headers, path: "samples/ti_ina226.pdf", contentType: "application/pdf" });
  });
  await parse("not.pdf", "Non-PDF response");
  await parse("missing.pdf", "PDF fetch failed: HTTP 404");
  await panel.evaluate(() => window.testSource.url = "https://pdf.example/ti.pdf#page=2");
  await panel.click("#btnParseTab");
  await panel.waitForFunction(() => document.querySelector("#docTitle").textContent === "INA226");
  assert.deepEqual(requests, ["https://pdf.example/not.pdf", "https://pdf.example/missing.pdf", "https://pdf.example/ti.pdf"]);
  assert.deepEqual(await panel.evaluate(() => window.requestedOrigins), Array(4).fill(["https://pdf.example/*"]));
  const url = panel.url();
  await panel.locator("#regList .page-btn").first().click();
  await panel.waitForFunction(() => document.querySelector("#statusBanner").textContent.includes("Source PDF tab changed"));
  assert.equal(panel.url(), url);
  const missingTab = await panel.evaluate(() => chrome.runtime.sendMessage({ type: "JUMP_TO_PDF_PAGE", sourceTabId: 2147483646, sourceUrl: "https://pdf.example/ti.pdf", page: 2 }));
  assert.equal(missingTab.ok, false);
  assert.match(missingTab.reason, /No tab/);
  console.log("S03/S08/S14 simulated tab + grant boundary: https://pdf.example/*; denial/invalid URL/sniff requests=0; HTML/404 blocked; GET bodies=0; changed/closed tabs blocked");
}

async function run() {
  const root = path.resolve(process.argv[2] || "extension");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json")));
  assert.deepEqual(manifest.permissions, ["sidePanel", "activeTab", "storage", "contextMenus", "scripting"]);
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"]);
  assert.equal(manifest.host_permissions, undefined);
  const browser = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
    viewport: { width: 1280, height: 800 },
  });
  try {
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker");
    const panel = await browser.newPage();
    const errors = [];
    const requests = [];
    const downloads = [];
    panel.on("pageerror", error => errors.push(error.message));
    panel.on("console", message => {
      if (/Content Security Policy|unsafe-eval/i.test(message.text())) errors.push(message.text());
    });
    panel.on("download", download => downloads.push(download.suggestedFilename()));
    await browser.route(/^https?:/, route => {
      requests.push(route.request().url());
      return route.abort();
    });
    panel.setDefaultTimeout(10000);
    await panel.goto(new URL("sidepanel.html", worker.url()).href);
    const load = async file => {
      const before = await panel.textContent("#docTitle");
      await panel.setInputFiles("#fileInput", `samples/${file}.pdf`);
      await panel.waitForFunction(previous => {
        const visible = id => !document.getElementById(id).classList.contains("hidden");
        return visible("statusBanner") || (visible("workspace") && !visible("progressBar") &&
          document.getElementById("docTitle").textContent !== previous);
      }, before, { timeout: 60000 });
      assert.equal(await panel.textContent("#statusBanner"), "");
      assert.match(await panel.textContent("#docStats"), /\d+ ms end-to-end/);
    };
    const select = async text => {
      await worker.evaluate(text => chrome.runtime.sendMessage({ type: "CONTEXT_LOOKUP", text, ts: Date.now() }), text);
    };
    const shot = async name => {
      if (!process.env.SL_SCREENSHOTS) return;
      await panel.waitForSelector("#toast", { state: "hidden" });
      await panel.screenshot({ path: `dist/store_assets/cws_061_${name}_1280x800.png` });
    };
    await load("ti_ina226");
    console.log("S10", await panel.textContent("#docStats"));
    await select("0x4127");
    assert.equal(await panel.inputValue("#pendingHex"), "0x4127");
    assert.equal(await panel.locator(".calc-wrap:visible").count(), 0);
    const config = panel.locator("#regList .card").filter({ hasText: "CONFIGURATION" }).first();
    await config.locator(".expand-btn").click();
    assert.equal(await config.locator(".calc-hex").innerText(), "0x4127 (16b)");
    assert.match(await config.locator(".calc-c").innerText(), /0x4000u/);
    await shot("calculator");
    await config.locator(".page-btn").click();
    assert.match(await panel.innerText("#toast"), /^Local PDF: jump to page p\.\d+ in your PDF viewer$/);
    await panel.fill("#regSearch", "NO_SUCH_REGISTER");
    await panel.click("#btnExportC");
    assert.equal(await panel.innerText("#toast"), "0 matching items to export");
    assert.deepEqual(downloads, []);
    await panel.click('[data-tab="pins"]');
    await shot("pinout");
    await panel.fill("#pinSearch", "SDA");
    await panel.click('[data-tab="search"]');
    await panel.fill("#fullSearch", "shunt");
    await panel.click("#btnRunSearch");
    assert.ok(await panel.locator("#searchResults .card").count() > 0);
    await shot("search");
    await panel.click("#btnCopyContext");
    await panel.waitForFunction(() => document.querySelector("#toast").textContent.startsWith("Copied"));
    await load("esp32-c3_datasheet_en");
    for (const id of ["fullSearch", "regSearch", "pinSearch", "pendingHex"]) assert.equal(await panel.inputValue(`#${id}`), "");
    assert.equal(await panel.textContent("#searchResults"), "");
    await select("0x4127");
    assert.equal(await panel.innerText("#toast"), "No bitfield registers in current datasheet");
    console.log("S05-S09 INA226 explicit 0x4127; ESP32-C3 warning; empty downloads=0; local jump hint; filters cleared");
    const firstTwo = await panel.locator("#docSwitcher option").evaluateAll(options => options.map(option => option.value));
    assert.equal(firstTwo.length, 2);
    await panel.click('[data-tab="registers"]');
    await load("bosch_bme280");
    await shot("registers");
    await load("ti_ads1115");
    await load("ti_ina219");
    await panel.selectOption("#docSwitcher", firstTwo[0]);
    await select("0x4127");
    await load("rp2040-datasheet");
    assert.equal(await panel.inputValue("#pendingHex"), "");
    const keys = await panel.locator("#docSwitcher option").evaluateAll(options => options.map(option => option.value));
    assert.equal(keys.length, 5);
    assert.equal(keys[3], firstTwo[0]);
    assert.equal(keys.includes(firstTwo[1]), false);
    console.log("S09 LRU A B C D E A F => C D E A F; S10", await panel.textContent("#docStats"));
    await shot("rp2040");
    await panel.setInputFiles("#fileInput", { name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\ninvalid") });
    await panel.waitForSelector("#statusBanner:visible");
    assert.match(await panel.innerText("#statusBanner"), /PDF parse failed/);
    await panel.waitForFunction(() => document.querySelector("#progressBar").classList.contains("hidden"));
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
    assert.equal(await panel.locator('[id*="byok" i]').count(), 0);
    console.log("S01/S04/S13 local HTTP requests=0; cloud controls=0; CSP/page errors=0; corrupt PDF rejected");
    await panel.click("#btnParseTab");
    await panel.waitForFunction(() => /Sniff failed|Tab access unavailable/.test(document.querySelector("#statusBanner").textContent));
    assert.deepEqual(requests, []);
    console.log("S14", await panel.innerText("#statusBanner"), "fetches=0");
    assert.equal(panel.workers().length, 0);
    await panel.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException("write denied", "NotAllowedError"));
      document.querySelector("#btnCopyContext").click();
      delete navigator.clipboard.writeText;
    });
    assert.equal(await panel.innerText("#statusBanner"), "Clipboard write failed: write denied");
    console.log("S14 simulated clipboard denial:", await panel.innerText("#statusBanner"));
    await panel.evaluate(() => {
      const files = new DataTransfer();
      files.items.add(new File([""], "unreadable.pdf"));
      const input = document.getElementById("fileInput");
      input.files = files.files;
      input.files[0].arrayBuffer = () => Promise.reject(new DOMException("read denied", "NotReadableError"));
      input.dispatchEvent(new Event("change"));
    });
    assert.equal(await panel.innerText("#statusBanner"), "Local file read failed: read denied");
    console.log("S13 live PDF workers=0; S14 simulated read failure:", await panel.innerText("#statusBanner"));
    await checkDownloadBoundary(panel, requests);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
