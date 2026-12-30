import { evaluateAlerts } from "./alerts.js";
import { MARKETS, createEmptyMarketStatus } from "./config.js";
import { getMarketSession } from "./market-session.js";
import { fetchQuotesForWatchlist } from "./quotes/market-service.js";
import { handleLongbridgeMessage } from "./longbridge-auth.js";
import { refreshLongbridgeQuotes } from "./quotes/longbridge-quotes.js";
import {
  collectWatchlistIds,
  ensureStorageState,
  getStorageState,
  normalizeWatchlist,
  pruneObjectByIds
} from "./storage.js";

const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
const OFFSCREEN_DOCUMENT_URL = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
const OFFSCREEN_REFRESH_REASONS = ["WORKERS"];
const DEFAULT_REFRESH_INTERVAL_SECONDS = 30;
const MIN_REFRESH_INTERVAL_SECONDS = 1;
const MAX_REFRESH_INTERVAL_SECONDS = 30;
const REFRESH_ALARM_NAME = "stock-refresh-watchdog";
const REFRESH_ALARM_PERIOD_MINUTES = 0.5;

let creatingOffscreenDocument = null;
let refreshInFlight = null;

function normalizeRefreshIntervalSeconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_REFRESH_INTERVAL_SECONDS;
  }

  return Math.min(
    MAX_REFRESH_INTERVAL_SECONDS,
    Math.max(MIN_REFRESH_INTERVAL_SECONDS, Math.round(numeric))
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasWatchlistItems(watchlist) {
  return collectWatchlistIds(watchlist).size > 0;
}

function applyWatchlistUpdates(watchlist, updates) {
  const nextWatchlist = normalizeWatchlist(watchlist);

  MARKETS.forEach((market) => {
    nextWatchlist[market] = nextWatchlist[market].map((stock) => {
      const patch = updates[stock.id];
      return patch ? { ...stock, ...patch } : stock;
    });
  });

  return nextWatchlist;
}

function buildLoadingStatus(watchlist, previousStatus = createEmptyMarketStatus()) {
  const nextStatus = createEmptyMarketStatus();

  MARKETS.forEach((market) => {
    const hasItems = (watchlist[market] || []).length > 0;
    nextStatus[market] = {
      ...previousStatus[market],
      loading: hasItems,
      error: hasItems ? "" : previousStatus[market]?.error || ""
    };
  });

  return nextStatus;
}

async function hasOffscreenDocument() {
  if (!chrome.offscreen) {
    return false;
  }

  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [OFFSCREEN_DOCUMENT_URL]
    });
    return contexts.length > 0;
  }

  const matchedClients = await self.clients.matchAll();
  return matchedClients.some((client) => client.url === OFFSCREEN_DOCUMENT_URL);
}

async function ensureOffscreenRefresher() {
  if (!chrome.offscreen) {
    return;
  }

  if (await hasOffscreenDocument()) {
    return;
  }

  if (creatingOffscreenDocument) {
    await creatingOffscreenDocument;
    return;
  }

  creatingOffscreenDocument = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: OFFSCREEN_REFRESH_REASONS,
    justification: "Run second-level stock refresh intervals in the background"
  });

  try {
    await creatingOffscreenDocument;
  } finally {
    creatingOffscreenDocument = null;
  }
}

async function stopOffscreenRefresher() {
  if (!chrome.offscreen) {
    return;
  }

  if (!(await hasOffscreenDocument())) {
    return;
  }

  await chrome.offscreen.closeDocument();
}

async function sendOffscreenConfig(enabled, intervalSeconds) {
  if (!chrome.offscreen) {
    return;
  }

  let lastError = null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "OFFSCREEN_REFRESHER_CONFIG",
        enabled,
        intervalSeconds
      });

      if (response?.ok === false) {
        throw new Error(response.error || "Failed to configure offscreen refresher");
      }

      return;
    } catch (error) {
      lastError = error;
      await delay(100);
    }
  }

  if (lastError) {
    throw lastError;
  }
}

async function syncRefreshAlarm(shouldRun) {
  if (!chrome.alarms) {
    return;
  }

  if (!shouldRun) {
    await chrome.alarms.clear(REFRESH_ALARM_NAME);
    return;
  }

  const existing = await chrome.alarms.get(REFRESH_ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(REFRESH_ALARM_NAME, {
      delayInMinutes: REFRESH_ALARM_PERIOD_MINUTES,
      periodInMinutes: REFRESH_ALARM_PERIOD_MINUTES
    });
  }
}

function isRefreshStale(meta, intervalSeconds, toleranceMs = 0) {
  const last = meta?.lastRefreshAt ? Date.parse(meta.lastRefreshAt) : 0;
  if (!last) {
    return true;
  }

  return Date.now() - last > intervalSeconds * 1000 * 2 + 15000 + toleranceMs;
}

// 定时器（offscreen）在浏览器休眠、系统睡眠、service worker 被回收后可能停摆，
// alarms 是唯一能跨这些状态唤醒扩展的机制，用它兜底补数据并重建刷新器。
async function watchdogTick() {
  const state = await getStorageState();
  const shouldRun = state.settings.autoRefresh && hasWatchlistItems(state.watchlist);
  await syncRefreshAlarm(shouldRun);

  if (!shouldRun) {
    return;
  }

  try {
    if (!(await hasOffscreenDocument())) {
      await updateOffscreenInterval();
    }
  } catch (error) {
    console.warn("Failed to repair offscreen refresher", error);
  }

  const intervalSeconds = normalizeRefreshIntervalSeconds(state.settings.refreshIntervalSeconds);
  if (isRefreshStale(state.meta, intervalSeconds)) {
    await refreshQuotes("watchdog").catch(() => {});
  }
}

async function updateOffscreenInterval() {
  const state = await getStorageState();
  const shouldRun = state.settings.autoRefresh && hasWatchlistItems(state.watchlist);

  await syncRefreshAlarm(shouldRun);

  if (!shouldRun) {
    await stopOffscreenRefresher();
    return;
  }

  await ensureOffscreenRefresher();
  const intervalSeconds = normalizeRefreshIntervalSeconds(state.settings.refreshIntervalSeconds);
  try {
    await sendOffscreenConfig(true, intervalSeconds);
  } catch (error) {
    console.warn("Failed to sync offscreen refresh interval", error);
  }
}

async function setBadge(activeCount, alertsEnabled = true) {
  if (!alertsEnabled || activeCount <= 0) {
    await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({ title: "股票监控" });
    return;
  }

  await chrome.action.setBadgeBackgroundColor({ color: "#9f3f2b" });
  await chrome.action.setBadgeText({
    text: activeCount > 99 ? "99+" : String(activeCount)
  });
  await chrome.action.setTitle({
    title: `股票监控（${activeCount} 只触发股票）`
  });
}

async function syncBadgeFromStorage() {
  const state = await getStorageState();
  const { activeCount } = evaluateAlerts({
    watchlist: state.watchlist,
    quotes: state.quotes,
    settings: state.settings,
    previousAlertState: state.alertState
  });

  await setBadge(activeCount, state.settings.alertsEnabled);
}

async function refreshQuotesInternal(reason = "manual") {
  const state = await getStorageState();
  const ids = collectWatchlistIds(state.watchlist);

  if (!ids.size) {
    const emptyMeta = {
      ...state.meta,
      marketStatus: createEmptyMarketStatus()
    };
    await chrome.storage.local.set({
      quotes: {},
      alertState: {},
      meta: emptyMeta
    });
    await setBadge(0, state.settings.alertsEnabled);
    return { ok: true, reason };
  }

  await chrome.storage.local.set({
    meta: {
      ...state.meta,
      marketStatus: buildLoadingStatus(state.watchlist, state.meta.marketStatus)
    }
  });

  const usSession = getMarketSession("us");
  const { longbridgeConnection } = await chrome.storage.local.get("longbridgeConnection");
  const skipUs = state.watchlist.us.length > 0 &&
    longbridgeConnection?.status === "connected" && usSession?.state !== "regular";
  const result = await fetchQuotesForWatchlist(state.watchlist, { skipUs });
  const hasWatchlistUpdates = Object.keys(result.watchlistUpdates).length > 0;
  const nextWatchlist = hasWatchlistUpdates
    ? applyWatchlistUpdates((await chrome.storage.local.get("watchlist")).watchlist, result.watchlistUpdates)
    : state.watchlist;
  const nextIds = collectWatchlistIds(nextWatchlist);
  const nextQuotes = pruneObjectByIds(state.quotes, nextIds);

  Object.entries(result.quotes).forEach(([stockId, quote]) => {
    const previous = state.quotes[stockId] || {};
    nextQuotes[stockId] = quote.error ? { ...previous, ...quote } : quote;
  });

  const nextMeta = {
    ...state.meta,
    lastRefreshAt: new Date().toISOString(),
    marketStatus: result.marketStatus
  };

  const { alertState, activeCount } = evaluateAlerts({
    watchlist: nextWatchlist,
    quotes: nextQuotes,
    settings: state.settings,
    previousAlertState: state.alertState
  });

  const payload = {
    quotes: nextQuotes,
    meta: nextMeta,
    alertState,
    indexQuotes: result.indexQuotes || {}
  };

  if (hasWatchlistUpdates) {
    payload.watchlist = nextWatchlist;
  }

  await chrome.storage.local.set(payload);
  await setBadge(activeCount, state.settings.alertsEnabled);
  if (longbridgeConnection?.status === "connected" && nextWatchlist.us.length) {
    await refreshLongbridgeQuotes();
  }
  return { ok: true, reason };
}

function refreshQuotes(reason = "manual") {
  if (refreshInFlight) {
    if (reason === "add-stock") return refreshInFlight.then(() => refreshQuotes(reason));
    return refreshInFlight;
  }

  refreshInFlight = refreshQuotesInternal(reason).finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

async function initialize(shouldRefresh) {
  await ensureStorageState();
  await updateOffscreenInterval();
  await syncBadgeFromStorage();

  if (shouldRefresh) {
    const state = await getStorageState();
    if (hasWatchlistItems(state.watchlist)) {
      await refreshQuotes("startup");
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void initialize(true);
});

chrome.runtime.onStartup.addListener(() => {
  void initialize(true);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }

  if (changes.settings || changes.watchlist) {
    void updateOffscreenInterval();
  }

  if (changes.longbridgeConnection?.newValue?.status === "connected") {
    void refreshLongbridgeQuotes({ retryUnmatched: true });
  }

  if (changes.settings || changes.watchlist || changes.quotes || changes.alertState) {
    void syncBadgeFromStorage();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.url === chrome.runtime.getURL("longbridge.html")) {
    const authorization = handleLongbridgeMessage(message?.type);
    if (authorization) {
      authorization.then(sendResponse, () => sendResponse({ error: "provider" }));
      return true;
    }
  }

  if (message?.type === "REFRESH_QUOTES") {
    refreshQuotes(message.reason || "popup")
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "REFRESH_LONGBRIDGE") {
    refreshLongbridgeQuotes({ retryUnmatched: true })
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "SYNC_BADGE") {
    syncBadgeFromStorage()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "OFFSCREEN_REFRESH_TICK") {
    refreshQuotes("offscreen-tick")
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "OFFSCREEN_REFRESHER_READY") {
    updateOffscreenInterval()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== REFRESH_ALARM_NAME) {
      return;
    }
    void watchdogTick();
  });
}

// 从睡眠/最小化回来、或者用户切回 Chrome 时，如果数据已经过期就立刻补一次
if (chrome.windows?.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      return;
    }

    void (async () => {
      const state = await getStorageState();
      if (!state.settings.autoRefresh || !hasWatchlistItems(state.watchlist)) {
        return;
      }

      const intervalSeconds = normalizeRefreshIntervalSeconds(
        state.settings.refreshIntervalSeconds
      );
      if (isRefreshStale(state.meta, intervalSeconds, -15000)) {
        await refreshQuotes("focus").catch(() => {});
      }
    })();
  });
}
