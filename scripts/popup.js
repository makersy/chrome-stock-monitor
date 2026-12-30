import { MARKET_META, MARKETS, MARKET_INDICES, STORAGE_KEYS } from "./config.js";
import { getMarketSession, formatAge } from "./market-session.js";
import { isLongbridgeSnapshotStale } from "./longbridge-status.js";
import { initI18n, t, getLang, setLang } from "./i18n.js";
import { searchMarketSuggestions, shouldUseRemoteSearch } from "./data/search-provider.js";
import {
  getStorageState,
  getUiState,
  reorderWatchlistStocks,
  removeWatchlistStock,
  saveUiState,
  updateSettings,
  updateStockAlerts,
  upsertWatchlistStock,
  toggleStockPinned
} from "./storage.js";

const app = document.querySelector("#app");

const uiState = {
  activeMarket: "a",
  search: {
    a: "",
    hk: "",
    us: ""
  },
  searchResults: {
    a: [],
    hk: [],
    us: []
  },
  searchLoading: {
    a: false,
    hk: false,
    us: false
  },
  searchSource: {
    a: "local",
    hk: "local",
    us: "local"
  },
  isComposing: {
    a: false,
    hk: false,
    us: false
  },
  marketScroll: {
    a: 0,
    hk: 0,
    us: 0
  },
  settingsOpen: false,
  openAlertEditorId: null,
  errorMessage: "",
  dragSort: {
    pending: null,
    active: null
  }
};

const searchRequestIds = {
  a: 0,
  hk: 0,
  us: 0
};

const MIN_REFRESH_INTERVAL_SECONDS = 1;
const MAX_REFRESH_INTERVAL_SECONDS = 30;
const LONG_PRESS_DELAY_MS = 0;
const LONG_PRESS_MOVE_THRESHOLD = 10;
const EDGE_AUTO_SCROLL_ZONE = 30;
const EDGE_AUTO_SCROLL_STEP = 8;

let state = null;
let scrollSaveTimer = null;
let visibleUsSessionKey;
let longbridgeNeedsPatch = false;
const longbridge = {};
const LONG_BRIDGE_KEYS = ["longbridgeConnection", "longbridgeExtended"];
const usTradeClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatCurrency(_market, value) {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return Number(value).toFixed(2);
}

function formatIndexPrice(value) {
  if (!Number.isFinite(Number(value))) {
    return "--";
  }

  return Number(value).toFixed(2);
}

function formatPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return "--";
  }

  return `${number > 0 ? "+" : ""}${number.toFixed(2)}%`;
}

function getPriceClass(changePercent) {
  const value = Number(changePercent);
  if (value > 0) {
    return "up";
  }
  if (value < 0) {
    return "down";
  }
  return "flat";
}

function normalizeRefreshIntervalSeconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return MAX_REFRESH_INTERVAL_SECONDS;
  }

  return Math.min(
    MAX_REFRESH_INTERVAL_SECONDS,
    Math.max(MIN_REFRESH_INTERVAL_SECONDS, Math.round(numeric))
  );
}

function formatCompactCount(value) {
  return value > 99 ? "99+" : String(value);
}

function getTriggeredStockCountByMarket(market) {
  const stocks = state.watchlist[market] || [];
  return stocks.reduce((total, stock) => {
    const alertState = state.alertState[stock.id];
    const triggered = Boolean(alertState?.change?.active || alertState?.price?.active);
    return total + (triggered ? 1 : 0);
  }, 0);
}

function renderStockBadges(quote, alertState) {
  return [
    alertState.change?.active
      ? '<span class="alert-chip change" title="涨跌幅提醒已触发">幅</span>'
      : "",
    alertState.price?.active
      ? '<span class="alert-chip price" title="目标价提醒已触发">价</span>'
      : "",
    quote.error ? `<span class="dot err"></span>` : ""
  ]
    .filter(Boolean)
    .join("");
}

function getExistingIds(market) {
  return new Set((state.watchlist[market] || []).map((stock) => stock.id));
}

function getSuggestions(market) {
  return uiState.searchResults[market] || [];
}

function resetSearchState(market) {
  searchRequestIds[market] += 1;
  uiState.searchResults[market] = [];
  uiState.searchLoading[market] = false;
  uiState.searchSource[market] = "local";
}

async function loadSuggestionsForMarket(market, query, cursorPosition = null) {
  uiState.searchResults[market] = [];
  uiState.searchSource[market] = "local";

  const hasQuery = Boolean(String(query || "").trim());
  if (!hasQuery) {
    uiState.searchLoading[market] = false;
    render();
    if (cursorPosition !== null && !uiState.isComposing[market]) {
      focusSearchInput(market, cursorPosition);
    }
    return;
  }

  const useRemote = shouldUseRemoteSearch(market, query);
  const requestId = ++searchRequestIds[market];
  uiState.searchLoading[market] = useRemote;
  render();
  if (cursorPosition !== null && !uiState.isComposing[market]) {
    focusSearchInput(market, cursorPosition);
  }

  if (!useRemote) {
    return;
  }

  const { items, source } = await searchMarketSuggestions(
    market,
    query,
    getExistingIds(market),
    [],
    8
  );

  if (requestId !== searchRequestIds[market] || uiState.search[market] !== query) {
    return;
  }

  uiState.searchResults[market] = items;
  uiState.searchLoading[market] = false;
  uiState.searchSource[market] = source;
  render();
  if (cursorPosition !== null && !uiState.isComposing[market]) {
    focusSearchInput(market, cursorPosition);
  }
}

function captureActiveMarketScroll() {
  const body = app.querySelector("[data-market-body='1']");
  if (!(body instanceof HTMLElement)) {
    return;
  }

  uiState.marketScroll[uiState.activeMarket] = body.scrollTop;
}

function restoreActiveMarketScroll() {
  const body = app.querySelector("[data-market-body='1']");
  if (!(body instanceof HTMLElement)) {
    return;
  }

  body.scrollTop = uiState.marketScroll[uiState.activeMarket] || 0;
}

function isDragSortBusy() {
  return Boolean(uiState.dragSort.pending || uiState.dragSort.active);
}

function releasePointerCaptureSafe(element, pointerId) {
  if (!(element instanceof HTMLElement) || !Number.isInteger(pointerId)) {
    return;
  }

  try {
    if (element.hasPointerCapture(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
  } catch (_error) {
    // Ignore environments that do not support pointer capture.
  }
}

function clearPendingDragSort({ removePendingClass = true } = {}) {
  const pending = uiState.dragSort.pending;
  if (!pending) {
    return null;
  }

  if (Number.isInteger(pending.timerId)) {
    clearTimeout(pending.timerId);
  }
  if (removePendingClass && pending.lineEl instanceof HTMLElement) {
    pending.lineEl.classList.remove("reorder-pending");
  }
  releasePointerCaptureSafe(pending.lineEl, pending.pointerId);
  uiState.dragSort.pending = null;
  return pending;
}

function cleanupActiveDragSort(active) {
  if (!active) {
    return;
  }

  if (active.lineEl) {
    active.lineEl.classList.remove("drag-active", "reorder-pending");
    active.lineEl.style.position = "";
    active.lineEl.style.top = "";
    active.lineEl.style.left = "";
    active.lineEl.style.width = "";
    active.lineEl.style.zIndex = "";
    active.lineEl.style.pointerEvents = "";
  }

  if (active.placeholderEl) {
    active.placeholderEl.remove();
  }

  releasePointerCaptureSafe(active.lineEl, active.pointerId);
}

function updateDragSortPlaceholder(clientY) {
  const active = uiState.dragSort.active;
  if (!active) {
    return;
  }

  const bodyRect = active.bodyEl.getBoundingClientRect();
  if (clientY < bodyRect.top + EDGE_AUTO_SCROLL_ZONE) {
    active.bodyEl.scrollTop -= EDGE_AUTO_SCROLL_STEP;
  } else if (clientY > bodyRect.bottom - EDGE_AUTO_SCROLL_ZONE) {
    active.bodyEl.scrollTop += EDGE_AUTO_SCROLL_STEP;
  }

  const nextTop = clientY - active.offsetY;
  active.lineEl.style.top = `${nextTop}px`;

  const cards = Array.from(active.listEl.querySelectorAll(".stock-line")).filter(
    (card) => card !== active.lineEl
  );

  let insertBefore = null;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) {
      insertBefore = card;
      break;
    }
  }

  if (insertBefore) {
    active.listEl.insertBefore(active.placeholderEl, insertBefore);
  } else {
    active.listEl.append(active.placeholderEl);
  }
}

function activatePendingDragSort(pointerId, clientY) {
  const pending = uiState.dragSort.pending;
  if (!pending || pending.pointerId !== pointerId) {
    return;
  }

  const lineEl = pending.lineEl;
  if (!(lineEl instanceof HTMLElement) || !lineEl.isConnected) {
    clearPendingDragSort();
    return;
  }

  const bodyEl = lineEl.closest("[data-market-body='1']");
  const listEl = lineEl.closest(".list");
  if (!(bodyEl instanceof HTMLElement) || !(listEl instanceof HTMLElement)) {
    clearPendingDragSort();
    return;
  }

  const rect = lineEl.getBoundingClientRect();
  const placeholderEl = document.createElement("div");
  placeholderEl.className = "stock-line drag-placeholder";
  placeholderEl.style.height = `${rect.height}px`;
  placeholderEl.setAttribute("aria-hidden", "true");

  listEl.insertBefore(placeholderEl, lineEl.nextElementSibling);
  lineEl.classList.remove("reorder-pending");
  lineEl.classList.add("drag-active");
  lineEl.style.position = "fixed";
  lineEl.style.left = `${rect.left}px`;
  lineEl.style.top = `${rect.top}px`;
  lineEl.style.width = `${rect.width}px`;
  lineEl.style.zIndex = "1000";
  lineEl.style.pointerEvents = "none";

  try {
    lineEl.setPointerCapture(pointerId);
  } catch (_error) {
    // Ignore environments that do not support pointer capture.
  }

  uiState.dragSort.active = {
    pointerId,
    market: pending.market,
    stockId: pending.stockId,
    lineEl,
    listEl,
    bodyEl,
    placeholderEl,
    offsetY: clientY - rect.top
  };

  clearPendingDragSort({ removePendingClass: false });
  updateDragSortPlaceholder(clientY);
}

async function finishActiveDragSort() {
  const active = uiState.dragSort.active;
  if (!active) {
    return;
  }

  const { lineEl, placeholderEl, listEl, market } = active;
  if (placeholderEl instanceof HTMLElement && placeholderEl.isConnected) {
    listEl.insertBefore(lineEl, placeholderEl);
  }

  cleanupActiveDragSort(active);
  uiState.dragSort.active = null;

  const orderedIds = Array.from(listEl.querySelectorAll(".stock-line"))
    .map((card) => card.dataset.stockCard)
    .filter(Boolean);

  try {
    const changed = await reorderWatchlistStocks(market, orderedIds);
    if (changed) {
      await sendMessage({ type: "SYNC_BADGE" }).catch((error) => {
        throw error;
      });
    }
  } catch (error) {
    uiState.errorMessage = error.message || t("error.sortFailed");
  }

  render();
}

function cancelDragSort() {
  clearPendingDragSort();
  const active = uiState.dragSort.active;
  if (!active) {
    return;
  }

  const { lineEl, placeholderEl, listEl } = active;
  if (placeholderEl instanceof HTMLElement && placeholderEl.isConnected) {
    listEl.insertBefore(lineEl, placeholderEl);
  }
  cleanupActiveDragSort(active);
  uiState.dragSort.active = null;
  render();
}

function renderMarketTabs() {
  return `
    <section class="market-tabs" role="tablist" aria-label="${t("market.switch")}">
      ${MARKETS.map((market) => {
        const meta = MARKET_META[market];
        const active = market === uiState.activeMarket;
        const stockCount = (state.watchlist[market] || []).length;
        const triggeredCount = getTriggeredStockCountByMarket(market);
        const hasTriggered = triggeredCount > 0;
        return `
          <button
            type="button"
            class="market-tab ${active ? "active" : ""}"
            data-action="switch-market"
            data-market="${market}"
            data-accent="${meta.accent}"
            role="tab"
            aria-selected="${active ? "true" : "false"}"
            title="${t("market.switch")}"
          >
            <span class="market-tab-flag" aria-hidden="true">${meta.badge}</span>
            <span class="market-tab-count" data-market-stock-count="${market}">${stockCount}</span>
            <span
              class="market-tab-alert-count ${hasTriggered ? "active" : ""}"
              data-market-alert-count="${market}"
              ${hasTriggered ? "" : 'style="display:none"'}
            >${formatCompactCount(triggeredCount)}</span>
            <span class="sr-only">${t(meta.titleKey)}</span>
          </button>
        `;
      }).join("")}
    </section>
  `;
}

function renderIndexInfo(market) {
  const indices = MARKET_INDICES[market] || [];
  if (!indices.length) {
    return "";
  }

  const quotes = state.indexQuotes || {};

  const items = indices.map((idx) => {
    const q = quotes[idx.symbol];
    if (!q || q.error) {
      return `
        <span class="index-item">
          <span class="idx-name">${t(idx.nameKey)}</span>
          <span class="idx-nums">
            <span class="idx-price flat idx-placeholder">${q?.error ? "!" : "--"}</span>
          </span>
        </span>
      `;
    }

    const cls = getPriceClass(q.changePercent);
    return `
      <span class="index-item">
        <span class="idx-name">${t(idx.nameKey)}</span>
        <span class="idx-nums">
          <span class="idx-price ${cls}" data-idx-price="${idx.symbol}">${formatIndexPrice(q.price)}</span>
          <span class="idx-change ${cls}" data-idx-change="${idx.symbol}">${formatPercent(q.changePercent)}</span>
        </span>
      </span>
    `;
  });

  return `
    <span class="index-group">
      ${items.join('<span class="index-divider"></span>')}
    </span>
  `;
}

function renderControlRow() {
  return `
    <section class="control-row">
      ${renderMarketTabs()}
      ${renderIndexInfo(uiState.activeMarket)}
      <span class="feed-status" data-feed-status="1" data-state="idle" style="display:none"></span>
      <button
        type="button"
        class="market-tab settings-btn"
        data-action="toggle-settings"
        title="${t("settings.title")}"
        aria-label="${t("settings.title")}"
      >⚙</button>
    </section>
  `;
}

function longbridgeStatus() {
  return longbridge.longbridgeConnection?.status || "disconnected";
}

function longbridgeSnapshot(session) {
  const connection = longbridge.longbridgeConnection;
  const snapshot = longbridge.longbridgeExtended;
  return session?.key && connection?.status === "connected" &&
    snapshot?.connectionId === connection.connectionId && snapshot.sessionKey === session.key
    ? snapshot : null;
}

function renderLongbridgeSetting() {
  const status = longbridgeStatus();
  return `
    <section class="setting-item longbridge-setting">
      <span class="setting-icon longbridge-icon" aria-hidden="true">LB</span>
      <div class="longbridge-setting-copy">
        <strong>${t("longbridge.title")}</strong>
        <small>${t("longbridge.summary")}</small>
      </div>
      <span class="longbridge-pill" data-longbridge-status="${status}">${t(`longbridge.${status}`)}</span>
      <button type="button" class="longbridge-action" data-action="open-longbridge" data-longbridge-manage>
        ${t(status === "disconnected" ? "longbridge.connect" : "longbridge.manage")}
      </button>
    </section>`;
}

function patchLongbridgeSetting() {
  const pill = app.querySelector("[data-longbridge-status]");
  if (!pill) return;
  const status = longbridgeStatus();
  pill.dataset.longbridgeStatus = status;
  pill.textContent = t(`longbridge.${status}`);
  app.querySelector("[data-longbridge-manage]").textContent = t(
    status === "disconnected" ? "longbridge.connect" : "longbridge.manage"
  );
}

function renderSettingsPage() {
  const lang = getLang();
  return `
    <div class="shell">
      <div class="page-header">
        <button type="button" class="icon-action-sm" data-action="toggle-settings" title="${t("settings.back")}" aria-label="${t("settings.back")}">←</button>
        <span class="page-title">${t("settings.title")}</span>
      </div>
      <div class="settings-list">
        ${renderLongbridgeSetting()}
        <div class="setting-item">
          <span class="setting-icon">⟳</span>
          <span class="setting-label">${t("settings.autoRefresh")}</span>
          <label class="switch">
            <input type="checkbox" data-setting-key="autoRefresh" ${
              state.settings.autoRefresh ? "checked" : ""
            } />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <span class="setting-icon">⏱</span>
          <span class="setting-label">${t("settings.frequency")}</span>
          <div class="setting-number-wrap">
            <input
              class="setting-number"
              type="number"
              inputmode="numeric"
              min="${MIN_REFRESH_INTERVAL_SECONDS}"
              max="${MAX_REFRESH_INTERVAL_SECONDS}"
              step="1"
              data-setting-key="refreshIntervalSeconds"
              value="${normalizeRefreshIntervalSeconds(state.settings.refreshIntervalSeconds)}"
            />
            <span class="setting-unit">${t("settings.seconds")}</span>
          </div>
        </div>
        <div class="setting-item">
          <span class="setting-icon">🔔</span>
          <span class="setting-label">${t("settings.badgeAlert")}</span>
          <label class="switch">
            <input type="checkbox" data-setting-key="alertsEnabled" ${
              state.settings.alertsEnabled ? "checked" : ""
            } />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <span class="setting-icon">%</span>
          <span class="setting-label">${t("settings.changeAlert")}</span>
          <label class="switch">
            <input type="checkbox" data-setting-key="changeAlertEnabled" ${
              state.settings.changeAlertEnabled ? "checked" : ""
            } />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <span class="setting-icon">¥</span>
          <span class="setting-label">${t("settings.priceAlert")}</span>
          <label class="switch">
            <input type="checkbox" data-setting-key="priceAlertEnabled" ${
              state.settings.priceAlertEnabled ? "checked" : ""
            } />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <span class="setting-icon">🌐</span>
          <span class="setting-label">${t("settings.language")}</span>
          <div class="lang-toggle">
            <button
              type="button"
              class="lang-option ${lang === "zh" ? "active" : ""}"
              data-action="set-lang"
              data-lang="zh"
            >${t("lang.zh")}</button>
            <button
              type="button"
              class="lang-option ${lang === "en" ? "active" : ""}"
              data-action="set-lang"
              data-lang="en"
            >${t("lang.en")}</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderSuggestions(market) {
  const suggestions = getSuggestions(market);
  const isLoading = uiState.searchLoading[market];

  if (!uiState.search[market] || (!suggestions.length && !isLoading)) {
    return "";
  }

  return `
    <div class="suggestions">
      ${suggestions
        .map((stock) => {
          const label = stock.label || stock.name;
          if (stock.isAdded) {
            return `
              <div
                class="suggestion added"
                title="${escapeHtml(label)} 已在自选中"
              >
                <div class="suggestion-copy">
                  <div class="suggestion-name">${escapeHtml(label)}</div>
                  <div class="suggestion-meta">${escapeHtml(stock.code)} · ${escapeHtml(
                    stock.symbol
                  )}</div>
                </div>
                <span class="suggestion-added-icon">✓</span>
              </div>
            `;
          }
          return `
            <button
              class="suggestion"
              type="button"
              data-action="add-suggestion"
              data-market="${market}"
              data-symbol="${escapeHtml(stock.symbol)}"
              data-code="${escapeHtml(stock.code)}"
              data-name="${escapeHtml(stock.name)}"
              data-custom="${stock.isCustom ? "1" : "0"}"
              title="${t("stock.add")} ${escapeHtml(label)}"
            >
              <div class="suggestion-copy">
                <div class="suggestion-name">${escapeHtml(label)}</div>
                <div class="suggestion-meta">${escapeHtml(stock.code)} · ${escapeHtml(
                  stock.symbol
                )}</div>
              </div>
              <span class="suggestion-add">＋</span>
            </button>
          `;
        })
        .join("")}
      ${
        isLoading
          ? `<div class="suggestion-state">${t("search.loading")}</div>`
          : ""
      }
    </div>
  `;
}

function renderAlertEditor(stock) {
  if (uiState.openAlertEditorId !== stock.id) {
    return "";
  }

  const alerts = stock.alerts || {};
  return `
    <form class="alert-editor" data-alert-form="1" data-market="${stock.market}" data-stock-id="${
      stock.id
    }">
      <div class="alert-grid">
        <input type="number" step="0.1" min="0" name="changeThreshold" value="${escapeHtml(alerts.changeThreshold || "")}" placeholder="${t("alert.change.threshold")}" />
        <input type="number" step="0.01" name="priceTarget" value="${escapeHtml(alerts.priceTarget || "")}" placeholder="${t("alert.price.target")}" />
        <select name="priceDirection">
          <option value="gte" ${alerts.priceDirection !== "lte" ? "selected" : ""}>${t("alert.price.direction.gte")}</option>
          <option value="lte" ${alerts.priceDirection === "lte" ? "selected" : ""}>${t("alert.price.direction.lte")}</option>
        </select>
      </div>
      <div class="editor-actions">
        <button type="button" class="ghost" data-action="reset-alerts" data-market="${
          stock.market
        }" data-stock-id="${stock.id}">${t("alert.clear")}</button>
        <button type="submit" class="save">${t("alert.save")}</button>
      </div>
    </form>
  `;
}

function renderExtendedPrice(stockId, session, snapshot) {
  if (!session?.key || longbridgeStatus() !== "connected") return "";
  const quote = snapshot?.quotes[stockId];
  const label = t(`longbridge.session.${session.state}`);
  if (!quote) {
    const status = snapshot?.statuses?.[stockId] ?? (snapshot?.error ? "missing" : "waiting");
    return `<span class="sl-ext-placeholder">${label} · ${t(`longbridge.${status}`)}</span>`;
  }
  const time = usTradeClock.format(quote.timestamp);
  const trend = getPriceClass(quote.changePercent);
  return `<span class="sl-ext-label">${label}</span>
    <strong class="sl-ext-price ${trend}">$${formatCurrency("us", quote.price)}</strong>
    ${quote.changePercent === null ? "" : `<span class="sl-ext-price ${trend}">${formatPercent(quote.changePercent)}</span>`}
    <time class="sl-ext-time" datetime="${new Date(quote.timestamp).toISOString()}">${time} ET</time>`;
}

function renderStockCard(stock, session, snapshot) {
  const quote = state.quotes[stock.id] || {};
  const alertState = state.alertState[stock.id] || {};
  const priceClass = getPriceClass(quote.changePercent);
  const hasAlert = Boolean(stock.alerts.changeThreshold || stock.alerts.priceTarget);
  const badges = renderStockBadges(quote, alertState);
  const isPinned = Boolean(stock.isPinned);
  const lang = getLang();
  const nameEn = quote.nameEn || stock.nameEn || "";
  const displayName = lang === "en" && nameEn ? nameEn : stock.name;

  return `
    <article class="stock-line ${isPinned ? "pinned" : ""}" data-stock-card="${stock.id}" data-market="${stock.market}">
      <button type="button" class="sl-pin ${isPinned ? "active" : ""}" data-action="toggle-pin" data-market="${stock.market}" data-stock-id="${stock.id}" title="${isPinned ? "取消置顶" : "置顶"}" aria-label="${isPinned ? "取消置顶" : "置顶"}">📌</button>
      <div class="sl-name" title="按住拖动排序">
        <span class="sl-label" data-stock-name title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
        <span class="sl-code" data-stock-code>${escapeHtml(stock.code)}</span>
        <span class="sl-badges" data-stock-badges>${badges}</span>
      </div>
      <div class="sl-quote">
        <div class="sl-regular-quote">
          <span class="sl-price ${priceClass}" data-stock-price>${formatCurrency(stock.market, quote.price)}</span>
          <span class="sl-change ${priceClass}" data-stock-change>${formatPercent(quote.changePercent)}</span>
        </div>
        ${stock.market === "us" ? `<div class="sl-extended" data-stock-extended="${escapeHtml(stock.id)}" title="${t("longbridge.quoteHint")}">${renderExtendedPrice(stock.id, session, snapshot)}</div>` : ""}
      </div>
      <div class="sl-actions">
        <button type="button" class="icon-action-sm ${hasAlert ? "active" : ""}" data-action="toggle-alert-editor" data-stock-id="${stock.id}" title="${t("stock.alert")}" aria-label="${t("stock.alert")}">🔔</button>
        <button type="button" class="icon-action-sm danger" data-action="delete-stock" data-market="${stock.market}" data-stock-id="${stock.id}" title="${t("stock.remove")}" aria-label="${t("stock.remove")}">✕</button>
      </div>
    </article>
    ${renderAlertEditor(stock)}
  `;
}

function renderMarketColumn(market) {
  const meta = MARKET_META[market];
  const stocks = state.watchlist[market] || [];
  const marketStatus = state.meta.marketStatus[market] || {};
  const session = market === "us" ? getMarketSession("us") : null;
  const snapshot = longbridgeSnapshot(session);
  visibleUsSessionKey = session?.key;
  longbridgeNeedsPatch = false;

  const statusIcon = marketStatus.error ? "!" : "";
  const statusClass = marketStatus.error ? "error" : "";

  return `
    <section class="market">
      ${market === "us" ? `<aside class="longbridge-notice" data-longbridge-notice hidden>
        <span class="longbridge-notice-dot" aria-hidden="true"></span>
        <span class="longbridge-notice-copy" data-longbridge-notice-text role="status"></span>
        <button type="button" class="longbridge-action" data-action="open-longbridge" hidden></button>
      </aside>` : ""}
      <div class="add-panel">
        <div class="search-shell">
          <span class="search-icon">⌕</span>
          <input
            class="search-input"
            data-search-input="${market}"
            data-market="${market}"
            value="${escapeHtml(uiState.search[market])}"
            placeholder="${t(meta.hintKey)}"
          />
          <span
            class="search-status ${statusClass}"
            data-market-status="${market}"
            ${statusIcon ? "" : 'style="display:none"'}
          >${statusIcon}</span>
        </div>
        ${renderSuggestions(market)}
      </div>
      <div class="market-body" data-market-body="1">
        <div class="list">
          ${
            stocks.length
              ? stocks.map((stock) => renderStockCard(stock, session, snapshot)).join("")
              : `<div class="empty">${t("search.empty")}</div>`
          }
        </div>
      </div>
    </section>
  `;
}

function render() {
  if (uiState.settingsOpen) {
    app.innerHTML = renderSettingsPage();
    return;
  }

  captureActiveMarketScroll();

  app.innerHTML = `
    <div class="shell">
      ${renderControlRow()}
      ${uiState.errorMessage ? `<div class="error-banner">${escapeHtml(uiState.errorMessage)}</div>` : ""}
      <section class="market-stage">
        ${renderMarketColumn(uiState.activeMarket)}
      </section>
    </div>
  `;

  restoreActiveMarketScroll();
  patchFeedStatus();
}

function focusSearchInput(market, cursorPosition) {
  const input = app.querySelector(`[data-search-input="${market}"]`);
  if (!(input instanceof HTMLInputElement)) {
    return;
  }

  input.focus();
  const position = Number.isInteger(cursorPosition) ? cursorPosition : input.value.length;
  input.setSelectionRange(position, position);
}

async function refreshState() {
  state = await getStorageState();
  render();
}

function updateTrendClass(element, baseClass, changePercent) {
  if (!(element instanceof HTMLElement)) {
    return;
  }

  element.className = `${baseClass} ${getPriceClass(changePercent)}`;
}

function patchMarketStatus(market) {
  const statusElement = app.querySelector(`[data-market-status="${market}"]`);
  if (!(statusElement instanceof HTMLElement)) {
    return;
  }

  const marketStatus = state.meta.marketStatus[market] || {};
  const statusIcon = marketStatus.error ? "!" : "";

  statusElement.textContent = statusIcon;
  statusElement.classList.remove("loading", "error");
  if (marketStatus.error) {
    statusElement.classList.add("error");
  }
  statusElement.style.display = statusIcon ? "" : "none";
}

function patchExtendedPrices(session) {
  visibleUsSessionKey = session?.key;
  longbridgeNeedsPatch = false;
  const snapshot = longbridgeSnapshot(session);
  for (const element of app.querySelectorAll("[data-stock-extended]")) {
    element.innerHTML = renderExtendedPrice(element.dataset.stockExtended, session, snapshot);
  }
}

function patchVisibleStockCards() {
  const activeStocks = state.watchlist[uiState.activeMarket] || [];
  const stockById = new Map(activeStocks.map((stock) => [stock.id, stock]));
  const cards = app.querySelectorAll("[data-stock-card]");

  cards.forEach((card) => {
    if (!(card instanceof HTMLElement)) {
      return;
    }

    const stockId = card.dataset.stockCard;
    if (!stockId || !stockById.has(stockId)) {
      return;
    }

    const stock = stockById.get(stockId);
    const quote = state.quotes[stockId] || {};
    const alertState = state.alertState[stockId] || {};

    const nameEl = card.querySelector("[data-stock-name]");
    if (nameEl instanceof HTMLElement) {
      const lang = getLang();
      const nameEn = quote.nameEn || stock.nameEn || "";
      const displayName = lang === "en" && nameEn ? nameEn : stock.name;
      nameEl.textContent = displayName;
      nameEl.title = displayName;
    }

    const codeEl = card.querySelector("[data-stock-code]");
    if (codeEl instanceof HTMLElement) {
      codeEl.textContent = stock.code;
    }

    const badgesEl = card.querySelector("[data-stock-badges]");
    if (badgesEl instanceof HTMLElement) {
      badgesEl.innerHTML = renderStockBadges(quote, alertState);
    }

    const priceEl = card.querySelector("[data-stock-price]");
    if (priceEl instanceof HTMLElement) {
      priceEl.textContent = formatCurrency(stock.market, quote.price);
      updateTrendClass(priceEl, "sl-price", quote.changePercent);
    }

    const changeEl = card.querySelector("[data-stock-change]");
    if (changeEl instanceof HTMLElement) {
      changeEl.textContent = formatPercent(quote.changePercent);
      updateTrendClass(changeEl, "sl-change", quote.changePercent);
    }
  });
}

function patchMarketTabs() {
  MARKETS.forEach((market) => {
    const stockCountEl = app.querySelector(`[data-market-stock-count="${market}"]`);
    if (stockCountEl instanceof HTMLElement) {
      stockCountEl.textContent = String((state.watchlist[market] || []).length);
    }

    const alertCountEl = app.querySelector(`[data-market-alert-count="${market}"]`);
    if (!(alertCountEl instanceof HTMLElement)) {
      return;
    }

    const triggeredCount = getTriggeredStockCountByMarket(market);
    alertCountEl.textContent = formatCompactCount(triggeredCount);
    if (triggeredCount > 0) {
      alertCountEl.classList.add("active");
      alertCountEl.style.display = "";
      return;
    }

    alertCountEl.classList.remove("active");
    alertCountEl.style.display = "none";
  });
}

function patchIndexInfo() {
  const market = uiState.activeMarket;
  const indices = MARKET_INDICES[market] || [];
  if (!indices.length) {
    return;
  }

  const quotes = state.indexQuotes || {};

  indices.forEach((idx) => {
    const q = quotes[idx.symbol];
    const priceEl = app.querySelector(`[data-idx-price="${idx.symbol}"]`);
    const changeEl = app.querySelector(`[data-idx-change="${idx.symbol}"]`);

    if (!q || q.error) {
      if (priceEl instanceof HTMLElement) {
        priceEl.textContent = q?.error ? "!" : "--";
        priceEl.className = "idx-price flat idx-placeholder";
      }
      if (changeEl instanceof HTMLElement) {
        changeEl.textContent = "";
      }
      return;
    }

    const cls = getPriceClass(q.changePercent);

    if (priceEl instanceof HTMLElement) {
      priceEl.textContent = formatIndexPrice(q.price);
      priceEl.className = `idx-price ${cls}`;
    }

    if (changeEl instanceof HTMLElement) {
      changeEl.textContent = formatPercent(q.changePercent);
      changeEl.className = `idx-change ${cls}`;
    }
  });
}

function compactAge(iso) {
  const timestamp = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(timestamp)) {
    return "";
  }

  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

function describeFeedStatus(session) {
  const market = uiState.activeMarket;
  const stocks = state.watchlist[market] || [];

  if (!stocks.length) {
    return { state: "idle", text: "", title: "" };
  }

  const intervalSeconds = normalizeRefreshIntervalSeconds(
    state.settings.refreshIntervalSeconds
  );
  const age = compactAge(state.meta.lastRefreshAt);
  const fullAge = formatAge(state.meta.lastRefreshAt);
  const last = state.meta.lastRefreshAt ? Date.parse(state.meta.lastRefreshAt) : 0;
  const stale = !last || Date.now() - last > intervalSeconds * 1000 * 2 + 15000;

  if (!session) {
    return { state: "idle", text: "", title: "" };
  }

  if (session.key) {
    return {
      state: "extended",
      text: t(`longbridge.session.${session.state}`),
      title: t(longbridgeStatus() === "connected" ? "longbridge.quoteHint" : "longbridge.notConnectedHint")
    };
  }

  if (session.state === "closed") {
    return {
      state: "closed",
      text: "休市",
      title: fullAge ? `休市，最后更新于 ${fullAge}` : "休市"
    };
  }

  if (stale) {
    return {
      state: "stale",
      text: `过期 ${age}`.trim(),
      title: `行情已经 ${fullAge} 未更新，正在自动重试。检查浏览器是否在运行、本机是否休眠。`
    };
  }

  return {
    state: "ok",
    text: session.label,
    title: `盘中，最后更新于 ${fullAge || "刚刚"}`
  };
}

let lastAutoKickAt = 0;

function patchLongbridgeNotice(session) {
  const notice = app.querySelector("[data-longbridge-notice]");
  if (!notice) return;
  const status = longbridgeStatus();
  notice.hidden = status === "connected" && (!session?.key || !state.watchlist.us.length);
  if (notice.hidden) return;

  const snapshot = longbridgeSnapshot(session);
  let message = "noticeConnect";
  let tone = "default";
  if (status === "expired") {
    message = "noticeExpired";
    tone = "warning";
  } else if (status === "connected") {
    if (snapshot?.error) {
      message = snapshot.error === "permission" ? "noticePermission" : "noticeUnavailable";
      tone = "warning";
    } else if (snapshot?.hasUnmatched) {
      message = "noticeUnmatched";
      tone = "warning";
    } else if (!state.settings.autoRefresh) {
      message = "noticePaused";
    } else if (!snapshot?.receivedAt) {
      message = "noticeWaiting";
    } else if (isLongbridgeSnapshotStale(
      snapshot,
      normalizeRefreshIntervalSeconds(state.settings.refreshIntervalSeconds)
    )) {
      message = "noticeStale";
      tone = "warning";
    } else {
      message = "noticeActive";
      tone = "active";
    }
  }

  notice.dataset.tone = tone;
  const copy = notice.querySelector("[data-longbridge-notice-text]");
  const text = t(`longbridge.${message}`);
  if (copy.textContent !== text) copy.textContent = text;
  const button = notice.querySelector("button");
  const canRefresh = status === "connected" && snapshot?.error !== "permission" &&
    (!state.settings.autoRefresh || tone === "warning");
  button.hidden = status === "connected" && snapshot?.error !== "permission" && !canRefresh;
  if (!button.hidden) {
    const label = canRefresh ? "refresh" : status === "connected" ? "manage" : "connect";
    button.dataset.action = canRefresh ? "refresh-longbridge" : "open-longbridge";
    const text = t(`longbridge.${label}`);
    if (button.textContent !== text) button.textContent = text;
  }
}

function patchFeedStatus() {
  if (!state) {
    return;
  }

  const element = app.querySelector("[data-feed-status]");
  if (!(element instanceof HTMLElement)) {
    return;
  }

  const session = getMarketSession(uiState.activeMarket);
  if (uiState.activeMarket === "us") {
    patchLongbridgeNotice(session);
    if ((longbridgeNeedsPatch || visibleUsSessionKey !== session?.key) && !isDragSortBusy()) {
      patchExtendedPrices(session);
    }
  }

  const status = describeFeedStatus(session);
  element.textContent = status.text;
  element.dataset.state = status.state;
  element.title = status.title || "";
  element.style.display = status.text ? "" : "none";

  // 盘中但数据过期 → 主动补一次，避免"看着不动"却没人去拉
  if (status.state === "stale" && Date.now() - lastAutoKickAt > 20000) {
    lastAutoKickAt = Date.now();
    void sendMessage({ type: "REFRESH_QUOTES", reason: "popup-stale" }).catch(() => {});
  }
}

function patchQuoteRelatedView() {
  if (!state || uiState.settingsOpen || isDragSortBusy()) {
    return;
  }

  patchMarketTabs();
  MARKETS.forEach((market) => patchMarketStatus(market));
  patchVisibleStockCards();
  patchIndexInfo();
  patchFeedStatus();
}

function getAlertSignature(alerts = {}) {
  return [
    alerts.changeThreshold || "",
    alerts.priceTarget || "",
    alerts.priceDirection === "lte" ? "lte" : "gte"
  ].join(":");
}

function getWatchlistStructureSignature(watchlist = {}) {
  return MARKETS.map((market) => {
    const items = Array.isArray(watchlist[market]) ? watchlist[market] : [];
    return items
      .map((stock) => {
        if (!stock) {
          return "";
        }
        return `${stock.id}|${stock.market}|${stock.symbol}|${getAlertSignature(stock.alerts)}`;
      })
      .join(",");
  }).join("||");
}

function hasWatchlistStructureChanged(previousWatchlist, nextWatchlist) {
  return (
    getWatchlistStructureSignature(previousWatchlist) !==
    getWatchlistStructureSignature(nextWatchlist)
  );
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      if (response?.ok === false) {
        reject(new Error(response.error || t("error.requestFailed")));
        return;
      }

      resolve(response);
    });
  });
}

async function manualRefresh(reason) {
  uiState.errorMessage = "";
  render();

  try {
    await sendMessage({
      type: "REFRESH_QUOTES",
      reason
    });
  } catch (error) {
    uiState.errorMessage = error.message || t("error.refreshFailed");
    render();
  }
}

async function addStockCandidate(stock) {
  const { added, limitReached } = await upsertWatchlistStock(stock);
  uiState.search[stock.market] = "";
  resetSearchState(stock.market);
  uiState.errorMessage = limitReached
    ? t("error.usWatchlistLimit")
    : added ? "" : t("error.stockExists");
  await refreshState();

  if (added) {
    await manualRefresh("add-stock");
  }
}

async function handleAddSuggestion(button) {
  await addStockCandidate({
    market: button.dataset.market,
    symbol: button.dataset.symbol,
    code: button.dataset.code,
    name: button.dataset.name,
    isCustom: button.dataset.custom === "1"
  });
}

async function handleDeleteStock(button) {
  await removeWatchlistStock(button.dataset.market, button.dataset.stockId);
  uiState.openAlertEditorId =
    uiState.openAlertEditorId === button.dataset.stockId ? null : uiState.openAlertEditorId;
  await refreshState();
  await sendMessage({ type: "SYNC_BADGE" });
}

async function handleTogglePin(button) {
  await toggleStockPinned(button.dataset.market, button.dataset.stockId);
  await refreshState();
}

async function handleSettingChange(target) {
  const key = target.dataset.settingKey;
  let value = target.type === "checkbox" ? target.checked : Number(target.value || "1");

  if (key === "refreshIntervalSeconds") {
    value = normalizeRefreshIntervalSeconds(target.value);
    target.value = String(value);
  }

  await updateSettings({ [key]: value });
  await refreshState();
  await sendMessage({ type: "SYNC_BADGE" });
}

function getFirstSuggestionForMarket(market) {
  const suggestions = getSuggestions(market);
  return suggestions[0] || null;
}

async function handleAlertSubmit(form) {
  const formData = new FormData(form);
  await updateStockAlerts(form.dataset.market, form.dataset.stockId, {
    changeThreshold: formData.get("changeThreshold"),
    priceTarget: formData.get("priceTarget"),
    priceDirection: formData.get("priceDirection")
  });
  uiState.openAlertEditorId = null;
  await refreshState();
  await sendMessage({ type: "SYNC_BADGE" });
}

async function resetAlerts(button) {
  await updateStockAlerts(button.dataset.market, button.dataset.stockId, {
    changeThreshold: "",
    priceTarget: "",
    priceDirection: "gte"
  });
  uiState.openAlertEditorId = null;
  await refreshState();
  await sendMessage({ type: "SYNC_BADGE" });
}

app.addEventListener("pointerdown", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }

  if (uiState.settingsOpen || uiState.openAlertEditorId) {
    return;
  }

  const nameArea = target.closest(".sl-name");
  if (!(nameArea instanceof HTMLElement)) {
    return;
  }

  if (event.pointerType === "mouse" && event.button !== 0) {
    return;
  }

  const lineEl = nameArea.closest(".stock-line");
  if (!(lineEl instanceof HTMLElement)) {
    return;
  }

  const market = lineEl.dataset.market;
  const stockId = lineEl.dataset.stockCard;
  if (!market || !MARKETS.includes(market) || !stockId) {
    return;
  }

  clearPendingDragSort();
  const pointerId = event.pointerId;
  lineEl.classList.add("reorder-pending");
  uiState.dragSort.pending = {
    pointerId,
    market,
    stockId,
    lineEl,
    startX: event.clientX,
    startY: event.clientY,
    lastY: event.clientY,
    timerId: null
  };

  if (LONG_PRESS_DELAY_MS <= 0) {
    activatePendingDragSort(pointerId, event.clientY);
    return;
  }

  uiState.dragSort.pending.timerId = setTimeout(() => {
    activatePendingDragSort(pointerId, uiState.dragSort.pending?.lastY ?? event.clientY);
  }, LONG_PRESS_DELAY_MS);
});

app.addEventListener(
  "pointermove",
  (event) => {
    const active = uiState.dragSort.active;
    const pending = uiState.dragSort.pending;
    if (!active && !pending) {
      return;
    }

    if (active && active.pointerId === event.pointerId) {
      event.preventDefault();
      updateDragSortPlaceholder(event.clientY);
      return;
    }

    if (!pending || pending.pointerId !== event.pointerId) {
      return;
    }

    pending.lastY = event.clientY;
    const deltaX = Math.abs(event.clientX - pending.startX);
    const deltaY = Math.abs(event.clientY - pending.startY);
    if (deltaX > LONG_PRESS_MOVE_THRESHOLD || deltaY > LONG_PRESS_MOVE_THRESHOLD) {
      clearPendingDragSort();
    }
  },
  { passive: false }
);

app.addEventListener("pointerup", async (event) => {
  if (uiState.dragSort.pending?.pointerId === event.pointerId) {
    clearPendingDragSort();
    return;
  }

  if (uiState.dragSort.active?.pointerId === event.pointerId) {
    await finishActiveDragSort();
  }
});

app.addEventListener("pointercancel", (event) => {
  if (
    uiState.dragSort.pending?.pointerId === event.pointerId ||
    uiState.dragSort.active?.pointerId === event.pointerId
  ) {
    cancelDragSort();
  }
});

app.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-action]");
  if (!target) {
    return;
  }

  const action = target.dataset.action;

  if (action === "toggle-settings") {
    uiState.settingsOpen = !uiState.settingsOpen;
    render();
    return;
  }

  if (action === "open-longbridge") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("longbridge.html") });
    return;
  }

  if (action === "refresh-longbridge") {
    target.disabled = true;
    try {
      await sendMessage({ type: "REFRESH_LONGBRIDGE" });
    } catch {
      uiState.errorMessage = t("error.refreshFailed");
      render();
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "switch-market") {
    const nextMarket = target.dataset.market;
    if (nextMarket && MARKETS.includes(nextMarket) && nextMarket !== uiState.activeMarket) {
      captureActiveMarketScroll();
      uiState.activeMarket = nextMarket;
      saveUiState(uiState);
      render();
    }
    return;
  }

  if (action === "add-suggestion") {
    await handleAddSuggestion(target);
    return;
  }

  if (action === "delete-stock") {
    await handleDeleteStock(target);
    return;
  }

  if (action === "toggle-pin") {
    await handleTogglePin(target);
    return;
  }

  if (action === "toggle-alert-editor") {
    uiState.openAlertEditorId =
      uiState.openAlertEditorId === target.dataset.stockId
        ? null
        : target.dataset.stockId;
    render();
    return;
  }

  if (action === "close-alert-editor") {
    uiState.openAlertEditorId = null;
    render();
    return;
  }

  if (action === "reset-alerts") {
    await resetAlerts(target);
  }

  if (action === "set-lang") {
    const lang = target.dataset.lang;
    if (lang && (lang === "zh" || lang === "en") && lang !== getLang()) {
      await setLang(lang);
      render();
    }
    return;
  }
});

app.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }

  const market = target.dataset.searchInput;
  if (market && MARKETS.includes(market)) {
    uiState.search[market] = target.value;
    if (target.isComposing || uiState.isComposing[market]) {
      return;
    }
    const cursorPosition = target.selectionStart ?? target.value.length;
    void loadSuggestionsForMarket(market, target.value, cursorPosition);
  }
});

app.addEventListener("compositionstart", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }

  const market = target.dataset.searchInput;
  if (market && MARKETS.includes(market)) {
    uiState.isComposing[market] = true;
  }
});

app.addEventListener("compositionend", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }

  const market = target.dataset.searchInput;
  if (market && MARKETS.includes(market)) {
    uiState.isComposing[market] = false;
    uiState.search[market] = target.value;
    const cursorPosition = target.selectionStart ?? target.value.length;
    void loadSuggestionsForMarket(market, target.value, cursorPosition);
  }
});

app.addEventListener("change", async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLSelectElement)) {
    return;
  }

  if (target.dataset.settingKey) {
    await handleSettingChange(target);
  }
});

app.addEventListener("keydown", async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }

  const market = target.dataset.searchInput;
  if (market && event.key === "Enter" && !event.isComposing && !uiState.isComposing[market]) {
    event.preventDefault();
    const suggestion = getFirstSuggestionForMarket(market);

    if (suggestion) {
      await addStockCandidate(suggestion);
    }
  }
});

app.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.alertForm) {
    return;
  }

  event.preventDefault();
  await handleAlertSubmit(form);
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }

  if (uiState.settingsOpen) {
    return;
  }

  if (!target.closest(".add-panel")) {
    let changed = false;
    MARKETS.forEach((market) => {
      if (uiState.search[market]) {
        uiState.search[market] = "";
        resetSearchState(market);
        changed = true;
      }
    });
    if (changed) {
      render();
    }
  }
});

chrome.storage.onChanged.addListener((_changes, areaName) => {
  if (areaName !== "local") {
    return;
  }

  let longbridgeChanged = false;
  for (const key of LONG_BRIDGE_KEYS) {
    if (_changes[key]) {
      longbridge[key] = _changes[key].newValue;
      longbridgeChanged = true;
    }
  }
  if (longbridgeChanged && state) {
    longbridgeNeedsPatch = true;
    if (uiState.settingsOpen && _changes.longbridgeConnection) patchLongbridgeSetting();
    else if (uiState.activeMarket === "us") patchFeedStatus();
  }

  const changedKeys = STORAGE_KEYS.filter((key) => Object.hasOwn(_changes, key));
  if (!changedKeys.length) {
    return;
  }

  if (!state) {
    void refreshState();
    return;
  }

  changedKeys.forEach((key) => {
    state[key] = _changes[key]?.newValue;
  });

  if (isDragSortBusy()) {
    return;
  }

  const watchlistStructureChanged = _changes.watchlist
    ? hasWatchlistStructureChanged(_changes.watchlist.oldValue, _changes.watchlist.newValue)
    : false;
  const shouldFullRender = changedKeys.some((key) => key === "settings") || watchlistStructureChanged;
  if (shouldFullRender) {
    render();
    return;
  }

  const shouldPatchQuotes = changedKeys.some(
    (key) => key === "watchlist" || key === "quotes" || key === "alertState" || key === "meta"
  );
  if (shouldPatchQuotes) {
    patchQuoteRelatedView();
  }
});

app.addEventListener(
  "scroll",
  (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.dataset.marketBody !== "1") {
      return;
    }

    uiState.marketScroll[uiState.activeMarket] = target.scrollTop;
  },
  true
);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    captureActiveMarketScroll();
    saveUiState(uiState);
  }
});

async function boot() {
  await initI18n();

  const [savedUi, provider] = await Promise.all([
    getUiState(), chrome.storage.local.get(LONG_BRIDGE_KEYS)
  ]);
  Object.assign(longbridge, provider);
  const requestedMarket = new URLSearchParams(location.search).get("market");
  if (MARKETS.includes(requestedMarket)) {
    document.documentElement.classList.add("standalone-monitor");
    uiState.activeMarket = requestedMarket;
    await saveUiState({ ...savedUi, activeMarket: requestedMarket });
  } else if (MARKETS.includes(savedUi.activeMarket)) {
    uiState.activeMarket = savedUi.activeMarket;
  }
  if (savedUi.marketScroll) {
    uiState.marketScroll = savedUi.marketScroll;
  }

  await refreshState();
  restoreActiveMarketScroll();

  const hasItems = MARKETS.some((market) => (state.watchlist[market] || []).length > 0);

  // 每次打开弹窗都先补一次，避免看到上次会话留下的旧价格
  if (hasItems) {
    await manualRefresh("popup-boot");
  }

  setInterval(patchFeedStatus, 1000);
}

void boot();
