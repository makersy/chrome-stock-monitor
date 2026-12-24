import { getMarketSession } from "../market-session.js";
import { expireLongbridgeConnection, getLongbridgeCredentials } from "../longbridge-auth.js";

const QUOTE_PATH = "/v1/quote/quotes";
const MAX_SYMBOLS = 500;
const MIN_REFRESH_MS = 30000;
const SESSION_FIELDS = {
  regular: ["last_done", "lastDone"],
  pre: ["pre_market_quote", "preMarketQuote"],
  post: ["post_market_quote", "postMarketQuote"],
  overnight: ["over_night_quote", "overNightQuote"]
};

let inFlight;
let lastRequestKey;
let retryAt = 0;

export function parseExtendedQuote(row, session, now) {
  const [snake, camel] = SESSION_FIELDS[session.state];
  const extended = session.state === "regular" ? row : row[snake] ?? row[camel];
  const price = Number(session.state === "regular"
    ? extended?.last_done ?? extended?.lastDone
    : extended?.last_done ?? extended?.lastDone);
  const timestamp = Number(extended?.timestamp) * 1000;
  if (!(price > 0 && Number.isFinite(price) && timestamp > 0 && timestamp <= now) ||
      getMarketSession("us", new Date(timestamp))?.key !== session.key) {
    return null;
  }

  const base = Number(extended.prev_close ?? extended.prevClose);
  const changePercent = base > 0 && Number.isFinite(base) ? (price / base - 1) * 100 : null;
  return { price, timestamp, changePercent };
}

async function requestBatch(symbols, { accessToken, region, origin }) {
  const response = await fetch(`${origin}${QUOTE_PATH}`, {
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
  });
  if (response.status === 401) return { error: "unauthorized" };
  if (response.status === 429) {
    const retryAfter = response.headers.get("Retry-After");
    const after = Number(retryAfter) * 1000 || Date.parse(retryAfter) - Date.now();
    return { error: "rate", backoff: Math.max(30000, after || 0) };
  }

  const payload = await response.json();
  if (Number(payload?.code) === 301604 || response.status === 403) return { error: "permission" };
  if (!response.ok || Number(payload?.code) !== 0 || !payload?.data) return { error: "unavailable" };
  return { rows: payload.data.secu_quote ?? payload.data.secuQuote ?? [] };
}

async function refresh(stocks) {
  const session = getMarketSession("us");
  if (!session?.key) return;

  const { longbridgeConnection, longbridgeExtended } = await chrome.storage.local.get([
    "longbridgeConnection", "longbridgeExtended"
  ]);
  if (longbridgeConnection?.status !== "connected") return;
  const { connectionId } = longbridgeConnection;

  const idsBySymbol = new Map();
  for (const { id, code } of stocks) {
    if (!/^[A-Z][A-Z0-9.-]*$/.test(code)) continue;
    const symbol = `${code}.US`;
    const ids = idsBySymbol.get(symbol);
    if (ids) ids.push(id);
    else idsBySymbol.set(symbol, [id]);
  }
  if (!idsBySymbol.size) return;

  const requestKey = `${connectionId}:${session.key}`;
  if (lastRequestKey === requestKey && Date.now() < retryAt) return;
  lastRequestKey = requestKey;
  retryAt = Date.now() + MIN_REFRESH_MS;

  const previous = longbridgeExtended?.connectionId === connectionId &&
    longbridgeExtended.sessionKey === session.key ? longbridgeExtended : null;
  const quotes = {};
  let error = "";
  try {
    let credentials = await getLongbridgeCredentials({ connectionId });
    if (!credentials) {
      error = "unavailable";
    } else {
      let renewed = false;
      const symbols = [...idsBySymbol.keys()];
      for (let i = 0; i < symbols.length; i += MAX_SYMBOLS) {
        const batch = symbols.slice(i, i + MAX_SYMBOLS);
        let result = await requestBatch(batch, credentials);
        if (result.error === "unauthorized" && !renewed) {
          renewed = true;
          credentials = await getLongbridgeCredentials({ connectionId, forceRefresh: true });
          result = credentials ? await requestBatch(batch, credentials) : { error: "unavailable" };
        }
        if (result.error === "unauthorized") {
          await expireLongbridgeConnection(connectionId);
          return;
        }
        if (result.error) {
          const backoff = result.backoff ?? (result.error === "permission" ? 60000 : 0);
          if (backoff) retryAt = Date.now() + backoff;
          error = result.error;
          break;
        }

        const now = Date.now();
        for (const row of result.rows) {
          const ids = idsBySymbol.get(row.symbol);
          if (!ids) continue;
          const quote = parseExtendedQuote(row, session, now);
          if (quote) {
            for (const id of ids) quotes[id] = quote;
          }
        }
      }
    }
  } catch {
    error = "unavailable";
  }

  if (error && previous?.error === error) return;
  if (!error && previous) {
    for (const { id } of stocks) {
      const cached = previous.quotes[id];
      if (cached && (!quotes[id] || cached.timestamp > quotes[id].timestamp)) quotes[id] = cached;
    }
  }
  const current = (await chrome.storage.local.get("longbridgeConnection")).longbridgeConnection;
  if (current?.connectionId !== connectionId || current.status !== "connected") return;
  await chrome.storage.local.set({
    longbridgeExtended: {
      connectionId,
      sessionKey: session.key,
      quotes: error ? previous?.quotes ?? {} : quotes,
      receivedAt: error ? previous?.receivedAt ?? null : Date.now(),
      error
    }
  });
}

export function refreshLongbridgeQuotes(stocks) {
  if (!stocks.length) return;
  inFlight ??= refresh(stocks).finally(() => { inFlight = null; });
  return inFlight;
}
