const MENU_ID = "siliconlens-lookup";

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error("SiliconLens sidePanel init failed:", err));
} else if (globalThis.browser?.sidebarAction?.toggle) {
  chrome.action?.onClicked?.addListener(() => {
    globalThis.browser.sidebarAction.toggle();
  });
}

function ensureContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'SiliconLens: Decode / Lookup "%s"',
      contexts: ["selection"],
    });
  });
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  ensureContextMenu();
  if (reason === "update") chrome.storage.local.remove("sl_byok").catch(console.error);
});
chrome.runtime.onStartup.addListener(ensureContextMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  const text = (info.selectionText || "").trim().slice(0, 120);
  if (!text) return;

  const payload = { type: "CONTEXT_LOOKUP", text, ts: Date.now() };
  chrome.storage.session.set({ sl_pending_lookup: payload }).catch(console.error);

  if (tab?.windowId !== undefined && chrome.sidePanel?.open) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
  } else if (globalThis.browser?.sidebarAction?.open) {
    globalThis.browser.sidebarAction.open().catch(console.error);
  }
  chrome.runtime.sendMessage(payload).catch(err => console.debug("Lookup queued for panel:", err.message));
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "JUMP_TO_PDF_PAGE" && Number.isInteger(msg.page) && msg.page > 0) {
    const { sourceTabId, sourceUrl } = msg;
    if (!Number.isInteger(sourceTabId) || !/^https?:\/\//i.test(sourceUrl)) {
      sendResponse({ ok: false, reason: "No source PDF tab" });
      return false;
    }
    chrome.tabs.get(sourceTabId, tab => {
      const error = chrome.runtime.lastError;
      if (error || tab?.url?.split("#")[0] !== sourceUrl || tab.pendingUrl) {
        sendResponse({ ok: false, reason: error?.message || "Source PDF tab changed or unavailable" });
        return;
      }
      const url = sourceUrl + "#page=" + msg.page;
      chrome.tabs.update(sourceTabId, { url, active: true }, updated => {
        const failure = chrome.runtime.lastError;
        if (failure || !updated) sendResponse({ ok: false, reason: failure?.message || "PDF navigation failed" });
        else sendResponse({ ok: true, url });
      });
    });
    return true;
  }

  if (msg?.type === "SNIFF_PAGE_DATASHEETS" && Number.isInteger(msg.tabId)) {
    (async () => {
      try {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: msg.tabId },
          func: () => {
            const out = [];
            const seen = new Set();
            for (const a of document.querySelectorAll("a[href]")) {
              const href = a.href || "";
              if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
              const txt = (a.innerText || a.getAttribute("aria-label") || a.title || "").replace(/\s+/g, " ").trim();
              const lowHref = href.toLowerCase();
              const lowTxt = txt.toLowerCase();
              const isPdf = /\.pdf(?:$|[?#])/i.test(lowHref) || /\/lit\/ds\/symlink\//i.test(lowHref) || /datasheet/i.test(lowHref);
              const isDsText = /(datasheet|reference manual|technical reference|data sheet|规格书|数据手册)/i.test(lowTxt);
              if (!isPdf && !isDsText) continue;
              if (!isPdf && !/pdf|download|lit|resource|media|doc/i.test(lowHref)) continue;
              seen.add(href);
              let score = 0;
              if (isDsText) score += 5;
              if (/\.pdf(?:$|[?#])/i.test(lowHref)) score += 3;
              if (/\/lit\/ds\/symlink\//i.test(lowHref)) score += 5;
              if (/errata|package|cad|3d|rohs|reach/i.test(lowTxt + " " + lowHref)) score -= 4;
              out.push({ url: href, label: (txt || href.split("/").pop() || "Datasheet PDF").slice(0, 72), score });
            }
            out.sort((a, b) => b.score - a.score);
            return out.slice(0, 8);
          },
        });
        sendResponse({ ok: true, links: result });
      } catch (err) {
        sendResponse({ ok: false, links: [], reason: err?.message || String(err) });
      }
    })();
    return true;
  }
  return false;
});
