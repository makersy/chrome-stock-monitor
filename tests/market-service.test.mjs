import test from "node:test";
import assert from "node:assert/strict";
import { fetchQuotesForWatchlist } from "../scripts/quotes/market-service.js";

test("skips Tencent US stock requests when Longbridge handles the US session", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    if (String(url).includes("push2.eastmoney.com")) {
      return Response.json({ data: { diff: [] } });
    }
    return new Response(new ArrayBuffer(0));
  });

  const result = await fetchQuotesForWatchlist({
    a: [{ id: "a:1", market: "a", symbol: "sh600000", code: "600000", name: "A" }],
    hk: [],
    us: [{ id: "us:aapl", market: "us", symbol: "usAAPL", code: "AAPL", name: "Apple" }]
  }, { skipUs: true });

  const stockQuoteRequest = urls.find((url) => url.includes("qt.gtimg.cn/q=") && !url.includes("usINX"));
  assert.ok(stockQuoteRequest);
  assert.match(stockQuoteRequest, /sh600000/);
  assert.equal(result.quotes["us:aapl"], undefined);
  assert.doesNotMatch(stockQuoteRequest, /usAAPL/);
});

test("regular Tencent name updates cannot overwrite the ticker with a vendor suffix", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("q=usNVDA")) return new Response('v_usNVDA="200~Nvidia~NVDA.OQ~142~140~141";');
    return String(url).includes("push2.eastmoney.com") ? Response.json({ data: { diff: [] } }) : new Response("");
  });
  const stock = { market: "us", id: "nvda", symbol: "usNVDA", code: "NVDA", name: "NVDA", longbridgeSymbol: "NVDA.US" };
  const result = await fetchQuotesForWatchlist({ us: [stock] });
  const updated = { ...stock, ...result.watchlistUpdates.nvda };
  assert.equal(updated.name, "Nvidia");
  assert.equal(updated.code, "NVDA");
  assert.equal(updated.longbridgeSymbol, "NVDA.US");
  assert.equal(result.quotes.nvda.code, "NVDA");
  assert.equal(result.quotes.nvda.price, 142);
});
