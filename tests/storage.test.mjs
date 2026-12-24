import test from "node:test";
import assert from "node:assert/strict";
import { upsertWatchlistStock } from "../scripts/storage.js";
import { MAX_US_WATCHLIST_STOCKS } from "../scripts/config.js";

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
