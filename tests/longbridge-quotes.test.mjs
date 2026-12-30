import test from "node:test";
import assert from "node:assert/strict";
import { getMarketSession } from "../scripts/market-session.js";
import { parseExtendedQuote, refreshLongbridgeQuotes } from "../scripts/quotes/longbridge-quotes.js";

const sessionAt = (iso) => getMarketSession("us", new Date(iso));
const asSeconds = (iso) => String(Date.parse(iso) / 1000);

function encodeVarint(value) {
  let number = BigInt(value);
  const bytes = [];
  while (number > 127n) { bytes.push(Number(number & 127n) | 128); number >>= 7n; }
  bytes.push(Number(number));
  return bytes;
}

function encodeStringField(field, value) {
  const body = [...new TextEncoder().encode(value)];
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(body.length), ...body];
}

function encodeValueField(field, value) {
  return [...encodeVarint(field << 3), ...encodeVarint(value)];
}

function encodeBytesField(field, body) {
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(body.length), ...body];
}

function encodeQuoteRows(rows) {
  return Uint8Array.from(rows.flatMap((row) => {
    const body = [
      ...encodeStringField(1, row.symbol),
      ...encodeStringField(2, row.last_done ?? "100"),
      ...encodeStringField(3, row.prev_close ?? "100")
    ];
    const timestamp = Number(row.timestamp ?? 0);
    if (timestamp) body.push(...encodeValueField(7, timestamp));
    for (const [field, key] of [[11, "pre_market_quote"], [12, "post_market_quote"], [13, "over_night_quote"]]) {
      const data = row[key];
      if (!data) continue;
      const nested = [
        ...encodeStringField(1, data.last_done),
        ...encodeValueField(2, Number(data.timestamp)),
        ...encodeStringField(7, data.prev_close ?? "100")
      ];
      body.push(...encodeBytesField(field, nested));
    }
    return encodeBytesField(1, body);
  }));
}

function encodeSocketResponse(command, requestId, status, body = new Uint8Array()) {
  const packet = new Uint8Array(10 + body.length);
  const view = new DataView(packet.buffer);
  packet[0] = 2;
  packet[1] = command;
  view.setUint32(2, requestId, false);
  packet[6] = status;
  packet[7] = body.length >> 16;
  packet[8] = body.length >> 8;
  packet[9] = body.length;
  packet.set(body, 10);
  return packet.buffer;
}

function decodeQuoteSymbols(body) {
  const bytes = new Uint8Array(body);
  const symbols = [];
  let offset = 0;
  while (offset < bytes.length) {
    let tag = bytes[offset++];
    let length = 0;
    let shift = 0;
    while (bytes[offset] & 128) { length |= (bytes[offset++] & 127) << shift; shift += 7; }
    length |= bytes[offset++] << shift;
    symbols.push(new TextDecoder().decode(bytes.subarray(offset, offset + length)));
    offset += length;
    void tag;
  }
  return symbols;
}

function installQuoteSocketMock(t, respond) {
  const original = globalThis.WebSocket;
  const requests = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(packet) {
      const bytes = new Uint8Array(packet);
      const command = bytes[1];
      const requestId = new DataView(bytes.buffer, bytes.byteOffset + 2, 4).getUint32(0, false);
      requests.push({ url: this.url, command, bytes });
      if (command === 2) {
        queueMicrotask(() => this.onmessage?.({ data: encodeSocketResponse(2, requestId, 0) }));
      } else if (command === 11) {
        const size = (bytes[8] << 16) | (bytes[9] << 8) | bytes[10];
        const symbols = decodeQuoteSymbols(bytes.subarray(11, 11 + size));
        queueMicrotask(() => this.onmessage?.({ data: encodeSocketResponse(11, requestId, 0, encodeQuoteRows(respond(symbols))) }));
      }
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = MockWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  return requests;
}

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
    watchlist: { us: [{ id: "aapl", code: "AAPL", longbridgeSymbol: "AAPL.US" }] },
    quotes: { aapl: { price: 100 } },
    alertState: { aapl: { price: { active: false } } }
  };
  const storage = {
    get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(local[key])])),
    set: async (entries) => Object.assign(local, structuredClone(entries))
  };
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local: storage } } });
  t.after(() => { delete globalThis.chrome; });

  const socketRequests = installQuoteSocketMock(t, () => [{
    symbol: "AAPL.US",
    post_market_quote: { timestamp: asSeconds("2026-12-18T21:23:00Z"), last_done: "124", prev_close: "100" }
  }]);
  const calls = [];
  let socketTokenCount = 0;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const pathname = new URL(url).pathname;
    calls.push(pathname);
    assert.equal(request.headers["x-dc-region"], "us");
    if (pathname === "/oauth2/token") {
      assert.equal(request.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "us_new", expires_in: 300 });
    }
    assert.equal(pathname, "/v1/socket/token");
    if (request.headers.Authorization === "Bearer us_initial") return new Response(null, { status: 401 });
    socketTokenCount += 1;
    if (socketTokenCount === 1) return Response.json({ code: 0, data: { otp: "us_otp" } });
    return new Response(null, { status: 429 });
  });

  await refreshLongbridgeQuotes();
  assert.deepEqual(calls, ["/v1/socket/token", "/oauth2/token", "/v1/socket/token"]);
  assert.deepEqual(socketRequests.map((request) => request.command), [2, 11]);
  assert.match(new TextDecoder().decode(socketRequests[0].bytes.subarray(11)), /need_over_night_quote/);
  assert.equal(local.longbridgeExtended.quotes.aapl.price, 124);
  assert.equal(local.quotes.aapl.price, 100);
  assert.equal(local.alertState.aapl.price.active, false);

  t.mock.timers.tick(30100);
  await refreshLongbridgeQuotes();
  assert.equal(local.longbridgeExtended.error, "rate");
  assert.equal(local.longbridgeExtended.quotes.aapl.price, 124);
  t.mock.timers.tick(20000);
  await refreshLongbridgeQuotes();
  assert.equal(calls.length, 4);
  t.mock.timers.tick(10000);
  await refreshLongbridgeQuotes();
  assert.equal(calls.length, 5);
});

function setupSession(t, stocks, respond, now = "2026-12-18T13:00:00Z") {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
  const connectionId = t.name;
  const local = {
    watchlist: { us: stocks },
    longbridgeConnection: { status: "connected", connectionId },
    longbridgeTokens: { connectionId, accessToken: "us_test", region: "us", expiresAt: Date.now() + 600000 }
  };
  const storage = {
    get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(local[key])])),
    set: async (entries) => Object.assign(local, structuredClone(entries))
  };
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local: storage } } });
  t.after(() => { delete globalThis.chrome; });
  const calls = [];
  const socketRequests = installQuoteSocketMock(t, (symbols) => {
    calls.push(["quotes", symbols]);
    return respond("quotes", symbols, local);
  });
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const endpoint = new URL(url).pathname.split("/").pop();
    if (new URL(url).pathname === "/v1/socket/token") return Response.json({ code: 0, data: { otp: "us_otp" } });
    const { symbol } = JSON.parse(request.body);
    calls.push([endpoint, symbol]);
    const rows = respond(endpoint, symbol, local);
    if (rows instanceof Response) return rows;
    return Response.json({ code: 0, data: { secu_static_info: rows } });
  });
  return { local, calls, socketRequests };
}

const info = (symbol) => ({ symbol, currency: "USD", board: "USMain" });
const premarket = (symbol) => ({ symbol, pre_market_quote: { last_done: "142", timestamp: String(Math.floor(Date.now() / 1000)) } });

test("connecting verifies only pending symbols, matches by identity, and persists successful and negative results", async (t) => {
  const stocks = ["NVDA", "BRK.B", "OTHER", "BAD"].map((code) => ({ id: code, code }));
  const { local, calls, socketRequests } = setupSession(t, stocks, (endpoint) => endpoint === "static-info"
    ? [info("BRK.B.US"), info("NVDA.US"), info("OTHER.HK"), { ...info("BAD.US"), currency: "HKD" }]
    : [{ symbol: "BRK.B.US" }, premarket("NVDA.US"), premarket("BAD.US")]);
  local.longbridgeConnection.status = "disconnected";
  await refreshLongbridgeQuotes();
  assert.deepEqual(calls, []);
  local.longbridgeConnection.status = "connected";
  await refreshLongbridgeQuotes({ retryUnmatched: true });
  assert.deepEqual(local.watchlist.us.map((s) => s.longbridgeSymbol), ["NVDA.US", "BRK.B.US", null, null]);
  assert.equal(local.longbridgeExtended.transport, "websocket");
  assert.equal(local.longbridgeExtended.quotes.NVDA?.price, 142);
  assert.equal(local.longbridgeExtended.quotes.BAD, undefined);
  assert.deepEqual(local.longbridgeExtended.statuses, { "BRK.B": "noTrade", OTHER: "unmatched", BAD: "unmatched" });
  t.mock.timers.tick(31000);
  await refreshLongbridgeQuotes();
  assert.deepEqual(calls, [
    ["static-info", ["NVDA.US", "BRK.B.US", "OTHER.US", "BAD.US"]],
    ["quotes", ["NVDA.US", "BRK.B.US"]], ["quotes", ["NVDA.US", "BRK.B.US"]]
  ]);
  local.watchlist.us.push({ code: "NEW", id: "new" });
  await refreshLongbridgeQuotes();
  assert.deepEqual(calls[3], ["static-info", ["NEW.US"]]);
  await refreshLongbridgeQuotes({ retryUnmatched: true });
  assert.deepEqual(calls[5], ["static-info", ["OTHER.US", "BAD.US", "NEW.US"]]);
});

test("an omitted quote triggers revalidation, while a valid quote without trades does not", async (t) => {
  const { local, calls } = setupSession(t, ["OLD", "AAPL"].map((id) => ({ id, code: id, longbridgeSymbol: `${id}.US` })),
    (endpoint) => endpoint === "quotes" ? [{ symbol: "AAPL.US" }] : []);
  await refreshLongbridgeQuotes();
  assert.deepEqual(calls, [["quotes", ["OLD.US", "AAPL.US"]], ["static-info", ["OLD.US"]]]);
  assert.deepEqual(local.longbridgeExtended.statuses, { OLD: "unmatched", AAPL: "noTrade" });
  assert.equal(local.watchlist.us[0].longbridgeSymbol, null);
});

test("failed verification is retried without poisoning the cache or blocking existing matches", async (t) => {
  let failing = true;
  const { local, socketRequests } = setupSession(t, [{ id: "new", code: "NVDA" }, { id: "a", code: "AAPL", longbridgeSymbol: "AAPL.US" }],
    (endpoint, symbols) => {
      if (endpoint === "quotes") return symbols.map(premarket);
      if (failing) throw new TypeError("offline");
      return symbols.map(info);
    });
  await refreshLongbridgeQuotes();
  assert.equal(local.longbridgeExtended.statuses.new, "verificationFailed");
  assert.equal(local.longbridgeExtended.quotes.a?.price, 142);
  assert.equal(local.watchlist.us[0].longbridgeSymbol, undefined);
  failing = false;
  t.mock.timers.tick(31000);
  await refreshLongbridgeQuotes();
  assert.equal(local.watchlist.us[0].longbridgeSymbol, "NVDA.US");
  assert.equal(local.longbridgeExtended.quotes.new.price, 142);
});

test("closed-market verification in batches preserves concurrent watchlist changes", async (t) => {
  const stocks = Array.from({ length: 501 }, (_, i) => ({ code: `S${i}`, id: `s${i}` }));
  const { local, calls } = setupSession(t, stocks, (_, symbols, state) => {
    if (symbols.length === 500) {
      state.watchlist.us.shift();
      state.watchlist.us.reverse();
      state.watchlist.us[0].isPinned = true;
    }
    return symbols.map(info);
  }, "2026-12-19T13:00:00Z");
  await refreshLongbridgeQuotes();
  assert.deepEqual(calls.map(([endpoint, symbols]) => [endpoint, symbols.length]), [["static-info", 500], ["static-info", 1]]);
  assert.equal(local.watchlist.us.length, 500);
  assert.equal(local.watchlist.us[0].longbridgeSymbol, "S500.US");
  assert.equal(local.watchlist.us[0].isPinned, true);
  assert.equal(local.watchlist.us.at(-1).id, "s1");
});

test("a disconnect during verification prevents saving a stale account's results", async (t) => {
  const { local } = setupSession(t, [{ id: "nvda", code: "NVDA" }], (_, symbols, state) => {
    state.longbridgeConnection = { status: "disconnected" };
    return symbols.map(info);
  });
  await refreshLongbridgeQuotes();
  assert.equal(local.watchlist.us[0].longbridgeSymbol, undefined);
  assert.equal(local.longbridgeExtended, undefined);
});
