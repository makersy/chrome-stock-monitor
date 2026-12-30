import { LONG_BRIDGE_MIN_REFRESH_INTERVAL_SECONDS, MAX_US_WATCHLIST_STOCKS } from "../config.js";
import { normalizeUsTicker } from "../data/search-provider.js";
import { getMarketSession } from "../market-session.js";
import { expireLongbridgeConnection, getLongbridgeCredentials } from "../longbridge-auth.js";
import { fetchLongbridgeRealtimeQuotes } from "./longbridge-stream.js";

const MIN_REFRESH_MS = LONG_BRIDGE_MIN_REFRESH_INTERVAL_SECONDS * 1000;
const SESSION_FIELDS = {
  pre: ["pre_market_quote", "preMarketQuote"],
  post: ["post_market_quote", "postMarketQuote"],
  overnight: ["over_night_quote", "overNightQuote"]
};

let inFlight;
let lastRequestKey;
let retryAt = 0;
let blockedUntil = 0;
let lastConnectionId;

export function parseExtendedQuote(row, session, now) {
  let extended = row;
  if (session.state !== "regular") {
    const [snake, camel] = SESSION_FIELDS[session.state];
    extended = row[snake] ?? row[camel];
  }
  const price = Number(extended?.last_done ?? extended?.lastDone);
  const timestamp = Number(extended?.timestamp) * 1000;
  if (!(price > 0 && Number.isFinite(price) && timestamp > 0 && timestamp <= now) ||
      getMarketSession("us", new Date(timestamp))?.key !== session.key) {
    return null;
  }

  const base = Number(extended.prev_close ?? extended.prevClose);
  const changePercent = base > 0 && Number.isFinite(base) ? (price / base - 1) * 100 : null;
  return { price, timestamp, changePercent };
}

async function requestBatch(endpoint, symbols, { accessToken, region, origin }) {
  const response = await fetch(`${origin}/v1/quote/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "x-dc-region": region
    },
    body: JSON.stringify({ symbol: symbols }),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000)
  }).catch(() => null);
  if (!response) return { error: "unavailable" };
  if (response.status === 401) return { error: "unauthorized" };
  if (response.status === 429) {
    const retryAfter = response.headers.get("Retry-After");
    const after = Number(retryAfter) * 1000 || Date.parse(retryAfter) - Date.now();
    return { error: "rate", backoff: Math.max(MIN_REFRESH_MS, after || 0) };
  }
  if (response.status === 403) return { error: "permission" };
  const payload = await response.json().catch(() => null);
  if (Number(payload?.code) === 301604) return { error: "permission" };
  if (!response.ok || Number(payload?.code) !== 0 || !payload?.data) return { error: "unavailable" };
  const rows = endpoint === "static-info"
    ? payload.data.secu_static_info ?? payload.data.secuStaticInfo
    : payload.data.secu_quote ?? payload.data.secuQuote;
  return Array.isArray(rows) ? { rows } : { error: "unavailable" };
}

// Both endpoints share the same token renewal and rate-limit budget for a refresh.
function createRequester(connectionId) {
  let credentials;
  let renewed = false;
  return async (endpoint, symbols) => {
    const rows = new Map();
    for (let i = 0; i < symbols.length; i += MAX_US_WATCHLIST_STOCKS) {
      const batch = symbols.slice(i, i + MAX_US_WATCHLIST_STOCKS);
      credentials ??= await getLongbridgeCredentials({ connectionId });
      if (!credentials) return { error: "unavailable" };
      let result = endpoint === "quotes"
        ? await fetchLongbridgeRealtimeQuotes(batch, credentials)
        : await requestBatch(endpoint, batch, credentials);
      if (result.error === "unauthorized" && !renewed) {
        renewed = true;
        credentials = await getLongbridgeCredentials({ connectionId, forceRefresh: true });
        if (!credentials) return { error: "unavailable" };
        result = endpoint === "quotes"
          ? await fetchLongbridgeRealtimeQuotes(batch, credentials)
          : await requestBatch(endpoint, batch, credentials);
      }
      if (result.error === "unauthorized") await expireLongbridgeConnection(connectionId);
      if (result.error) {
        if (result.backoff || result.error === "permission") {
          blockedUntil = Date.now() + (result.backoff || 60000);
        }
        return result;
      }
      const responseRows = result.rows instanceof Map ? result.rows.values() : result.rows;
      for (const row of responseRows) rows.set(row.symbol, row);
    }
    return { rows };
  };
}

async function verifySymbols(request, stocks, updates) {
  if (!stocks.length) return "";
  const candidates = new Set();
  for (const { code } of stocks) {
    if (code && normalizeUsTicker(code) === code) candidates.add(`${code}.US`);
  }
  const result = await request("static-info", [...candidates]);
  if (result.error) return result.error;
  for (const { id, code } of stocks) {
    const symbol = `${code}.US`;
    const row = result.rows.get(symbol);
    const matches = candidates.has(symbol) && row?.currency === "USD" &&
      (!row.board || row.board.startsWith("US"));
    // Absent = pending, null = checked and not matched. Never cache a transport error as a miss.
    updates.set(id, { code, longbridgeSymbol: matches ? symbol : null });
  }
  return "";
}

async function fetchSession(request, stocks, session, previous, updates, quotes, statuses) {
  const symbols = new Set();
  for (const stock of stocks) {
    const { longbridgeSymbol } = updates.get(stock.id) ?? stock;
    if (longbridgeSymbol === null) statuses[stock.id] = "unmatched";
    else if (longbridgeSymbol === undefined) statuses[stock.id] = "verificationFailed";
    else symbols.add(longbridgeSymbol);
  }
  if (!symbols.size) return "";
  const result = await request("quotes", [...symbols]);
  if (result.error) return result.error;

  const now = Date.now();
  const recheck = [];
  for (const stock of stocks) {
    const { id } = stock;
    const { longbridgeSymbol } = updates.get(id) ?? stock;
    if (!longbridgeSymbol) continue;
    const row = result.rows.get(longbridgeSymbol);
    if (!row) {
      statuses[id] = "missing";
      // Recheck once per absence, not on every poll or for a trade-less session.
      if (!updates.has(id) && previous?.statuses?.[id] !== "missing") recheck.push(stock);
      continue;
    }
    const quote = parseExtendedQuote(row, session, now);
    const cached = previous?.quotes[id];
    if (cached && (!quote || cached.timestamp > quote.timestamp)) quotes[id] = cached;
    else if (quote) quotes[id] = quote;
    else statuses[id] = "noTrade";
  }
  const error = await verifySymbols(request, recheck, updates);
  for (const { id } of recheck) {
    if (updates.get(id)?.longbridgeSymbol === null) statuses[id] = "unmatched";
    else if (error) statuses[id] = "verificationFailed";
  }
  return error;
}

async function refresh(retryUnmatched) {
  const { longbridgeConnection, longbridgeExtended, watchlist } = await chrome.storage.local.get([
    "longbridgeConnection", "longbridgeExtended", "watchlist"
  ]);
  const stocks = watchlist?.us;
  if (!stocks?.length || longbridgeConnection?.status !== "connected") return;
  const { connectionId } = longbridgeConnection;
  const session = getMarketSession("us");
  const previous = longbridgeExtended?.connectionId === connectionId &&
    longbridgeExtended.sessionKey === session.key ? longbridgeExtended : null;
  const pending = stocks.filter((stock) => stock.longbridgeSymbol === undefined ||
    (retryUnmatched && stock.longbridgeSymbol === null));
  if (!session.key && !pending.length) return;

  const requestKey = `${session.key}:${stocks.map((stock) => stock.id).sort().join(",")}`;
  if (lastConnectionId === connectionId) {
    if (Date.now() < blockedUntil || (!retryUnmatched && lastRequestKey === requestKey && Date.now() < retryAt)) return;
  } else {
    lastConnectionId = connectionId;
    blockedUntil = 0;
  }
  lastRequestKey = requestKey;
  retryAt = Date.now() + MIN_REFRESH_MS;

  const request = createRequester(connectionId);
  const updates = new Map();
  const quotes = {};
  const statuses = {};
  let error = await verifySymbols(request, pending, updates);
  if (session.key && (!error || error === "unavailable")) {
    const quoteError = await fetchSession(request, stocks, session, previous, updates, quotes, statuses);
    error = quoteError || error;
  }

  const current = await chrome.storage.local.get(updates.size ? ["longbridgeConnection", "watchlist"] : "longbridgeConnection");
  if (current.longbridgeConnection?.connectionId !== connectionId || current.longbridgeConnection.status !== "connected") return;
  const changes = {};
  // Merge into the latest list: the user may have edited alerts, reordered or removed stocks during I/O.
  if (updates.size) {
    for (const stock of current.watchlist.us) {
      const update = updates.get(stock.id);
      if (update && stock.code === update.code && stock.longbridgeSymbol !== update.longbridgeSymbol) {
        stock.longbridgeSymbol = update.longbridgeSymbol;
        changes.watchlist = current.watchlist;
      }
    }
  }
  if (session.key) {
    if (error) {
      for (const { id, longbridgeSymbol } of stocks) {
        if (quotes[id] || statuses[id]) continue;
        if (longbridgeSymbol === undefined && !updates.has(id)) statuses[id] = "verificationFailed";
        else if (previous?.quotes[id]) quotes[id] = previous.quotes[id];
      }
    }
    changes.longbridgeExtended = {
      connectionId, sessionKey: session.key, transport: "websocket", quotes, statuses,
      hasUnmatched: Object.values(statuses).includes("unmatched"),
      receivedAt: error ? previous?.receivedAt ?? null : Date.now(), error
    };
  }
  if (changes.watchlist || changes.longbridgeExtended) await chrome.storage.local.set(changes);
}

export function refreshLongbridgeQuotes({ retryUnmatched = false } = {}) {
  if (inFlight && retryUnmatched) return inFlight.then(() => refreshLongbridgeQuotes({ retryUnmatched }));
  inFlight ??= refresh(retryUnmatched).finally(() => { inFlight = null; });
  return inFlight;
}
