import test from "node:test";
import assert from "node:assert/strict";
import { getMarketSession } from "../scripts/market-session.js";
import { parseExtendedQuote, refreshLongbridgeQuotes } from "../scripts/quotes/longbridge-quotes.js";

const sessionAt = (iso) => getMarketSession("us", new Date(iso));
const asSeconds = (iso) => String(Date.parse(iso) / 1000);

for (const [time, expected] of [
  ["2026-12-18T09:00:00Z", "pre"],
  ["2026-12-18T14:30:00Z", "regular"],
  ["2026-12-18T21:00:00Z", "post"],
  ["2026-12-19T01:00:00Z", "closed"],
  ["2026-12-20T23:59:59Z", "closed"],
  ["2026-12-21T01:00:00Z", "overnight"],
  ["2026-12-21T09:00:00Z", "pre"],
  ["2026-07-07T08:00:00Z", "pre"]
]) {
  test(`New York session boundary: ${time} is ${expected}`, () => {
    assert.equal(sessionAt(time).state, expected);
  });
}

test("reports a Sunday night trade on Monday morning but never Friday's overnight data", () => {
  const now = "2026-12-21T07:00:00Z";
  const trade = "2026-12-21T02:15:00Z";
  const row = { over_night_quote: { timestamp: asSeconds(trade), last_done: "120", prev_close: "100" } };
  const quote = parseExtendedQuote(row, sessionAt(now), Date.parse(now));
  assert.equal(quote.price, 120);
  assert.ok(Math.abs(quote.changePercent - 20) < 1e-8);
  assert.equal(quote.timestamp, Date.parse(trade));
  row.over_night_quote.timestamp = asSeconds("2026-12-19T02:15:00Z");
  assert.equal(parseExtendedQuote(row, sessionAt(now), Date.parse(now)), null);
});

test("does not use a regular quote, another session, a future timestamp, or yesterday's trade as today's premarket price", () => {
  const now = "2026-12-18T13:00:00Z";
  const currentSession = sessionAt(now);
  for (const row of [
    { last_done: "55", timestamp: asSeconds(now) },
    { pre_market_quote: { last_done: "123", timestamp: asSeconds("2026-12-17T13:00:00Z") } },
    { pre_market_quote: { last_done: "123", timestamp: asSeconds("2026-12-18T13:00:01Z") } },
    { pre_market_quote: { last_done: "123", timestamp: asSeconds("2026-12-18T08:59:59Z") } },
    { pre_market_quote: { last_done: "", timestamp: asSeconds(now) } }
  ]) {
    assert.equal(parseExtendedQuote(row, currentSession, Date.parse(now)), null);
  }
});

 test("parses Longbridge regular-session quotes", () => {
  const now = "2026-12-18T15:00:00Z";
  const timestamp = "2026-12-18T14:59:30Z";
  const row = { last_done: "101.5", prev_close: "100", timestamp: asSeconds(timestamp) };
  const quote = parseExtendedQuote(row, sessionAt(now), Date.parse(now));
  assert.equal(quote.price, 101.5);
  assert.equal(quote.timestamp, Date.parse(timestamp));
  assert.ok(Math.abs(quote.changePercent - 1.5) < 1e-8);
});

test("a valid after-hours quote without a reference close does not invent a percentage", () => {
  const now = "2026-12-18T21:30:00Z";
  const timestamp = "2026-12-18T21:23:00Z";
  const row = { prevClose: "75", postMarketQuote: { lastDone: "88.23", timestamp: asSeconds(timestamp) } };
  assert.deepEqual(parseExtendedQuote(row, sessionAt(now), Date.parse(now)), {
    price: 88.23, timestamp: Date.parse(timestamp), changePercent: null
  });
});

test("refreshes a rejected token once, preserves the last trade on 429 and does not touch regular quotes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T21:30:00Z") });
  const local = {
    longbridgeConnection: { status: "connected", connectionId: "test-connection" },
    longbridgeTokens: {
      connectionId: "test-connection", accessToken: "us_initial", refreshToken: "us_refresh",
      clientId: "test-app", region: "us", expiresAt: Date.now() + 60000
    },
    quotes: { aapl: { price: 100 } },
    alertState: { aapl: { price: { active: false } } }
  };
  const storage = {
    get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(local[key])])),
    set: async (entries) => Object.assign(local, structuredClone(entries))
  };
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local: storage } } });
  t.after(() => { delete globalThis.chrome; });

  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push(new URL(url).pathname);
    assert.equal(request.headers["x-dc-region"], "us");
    if (url.endsWith("/oauth2/token")) {
      assert.equal(request.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "us_new", expires_in: 300 });
    }
    assert.deepEqual(JSON.parse(request.body), { symbol: ["AAPL.US"] });
    if (request.headers.Authorization === "Bearer us_initial") return new Response(null, { status: 401 });
    if (calls.length === 3) {
      return Response.json({ code: 0, data: { secu_quote: [{
        symbol: "AAPL.US",
        post_market_quote: { timestamp: asSeconds("2026-12-18T21:23:00Z"), last_done: "124", prev_close: "100" }
      }] } });
    }
    return new Response(null, { status: 429, headers: { "Retry-After": "45" } });
  });

  const stocks = [{ id: "aapl", code: "AAPL" }];
  await refreshLongbridgeQuotes(stocks);
  assert.deepEqual(calls, ["/v1/quote/quotes", "/oauth2/token", "/v1/quote/quotes"]);
  assert.equal(local.longbridgeExtended.quotes.aapl.price, 124);
  assert.equal(local.quotes.aapl.price, 100);
  assert.equal(local.alertState.aapl.price.active, false);

  t.mock.timers.tick(30100);
  await refreshLongbridgeQuotes(stocks);
  assert.equal(local.longbridgeExtended.error, "rate");
  assert.equal(local.longbridgeExtended.quotes.aapl.price, 124);
  t.mock.timers.tick(30000);
  await refreshLongbridgeQuotes(stocks);
  assert.equal(calls.length, 4);
});
