import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWatchlist, upsertWatchlistStock } from "../scripts/storage.js";
import { createManualCandidate } from "../scripts/data/stocks-data.js";
import { parseSuggestionResponse } from "../scripts/data/search-provider.js";
import { MAX_US_WATCHLIST_STOCKS } from "../scripts/config.js";

test("migrates legacy Tencent codes without changing identity, order, alerts or share class", () => {
  const alerts = { changeThreshold: "5", priceTarget: "140", priceDirection: "gte" };
  const watchlist = normalizeWatchlist({ us: [
    { market: "us", id: "us:usNVDA", symbol: "usNVDA", code: "NVDA.OQ", isPinned: true, alerts },
    { market: "us", id: "us:usBRK.B.N", symbol: "usBRK.B.N", code: "BRK.B.N" },
    { market: "us", symbol: "usJPM", code: "JPM.N", longbridgeSymbol: "JPM.US" },
    { market: "us", symbol: "usAAPL", code: "AAPL.OQ", longbridgeSymbol: "AAPL.OQ.US" }
  ] });
  assert.deepEqual(watchlist.us.map(({ id, code, symbol, longbridgeSymbol }) => [id, code, symbol, longbridgeSymbol]), [
    ["us:usNVDA", "NVDA", "usNVDA", undefined],
    ["us:usBRK.B.N", "BRK.B", "usBRK.B", undefined],
    ["us:usJPM", "JPM", "usJPM", "JPM.US"],
    ["us:usAAPL", "AAPL", "usAAPL", undefined]
  ]);
  assert.equal(watchlist.us[0].isPinned, true);
  assert.deepEqual(watchlist.us[0].alerts, alerts);
  assert.deepEqual(normalizeWatchlist(watchlist), watchlist);
});

test("manual entry and search agree without collapsing BRK.A and BRK.B", () => {
  const matches = parseSuggestionResponse('v_hint="us~brk.a.n~A~a~GP^us~brk.b.n~B~b~GP"', "us");
  assert.deepEqual(matches.map((item) => item.symbol), ["usBRK.A", "usBRK.B"]);
  assert.equal(createManualCandidate("us", "brk.b.us").symbol, "usBRK.B");
  assert.equal(createManualCandidate("us", "nvda.oq").code, "NVDA");
});

test("limits the US watchlist to the Longbridge batch size without rejecting existing stocks", async (t) => {
  const local = {
    watchlist: {
      a: [],
      hk: [],
      us: Array.from({ length: MAX_US_WATCHLIST_STOCKS }, (_, index) => ({
        id: `us:${index}`,
        market: "us",
        symbol: String(index),
        code: `S${index}`,
        name: `Stock ${index}`
      }))
    }
  };
  const storage = {
    get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(local[key])])),
    set: async (entries) => Object.assign(local, structuredClone(entries))
  };
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { local: storage } } });
  t.after(() => { delete globalThis.chrome; });

  const blocked = await upsertWatchlistStock({ market: "us", symbol: "extra", code: "EXTRA", name: "Extra" });
  assert.equal(blocked.limitReached, true);
  assert.equal(blocked.added, false);
  assert.equal(local.watchlist.us.length, MAX_US_WATCHLIST_STOCKS);

  const existing = await upsertWatchlistStock({ market: "us", symbol: "0", code: "S0", name: "Stock 0" });
  assert.equal(existing.limitReached, false);
  assert.equal(existing.added, false);
  assert.equal(local.watchlist.us.length, MAX_US_WATCHLIST_STOCKS);
});
