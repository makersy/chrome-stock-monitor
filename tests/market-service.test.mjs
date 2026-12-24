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

  await fetchQuotesForWatchlist({
    a: [{ id: "a:1", market: "a", symbol: "sh600000", code: "600000", name: "A" }],
    hk: [],
    us: [{ id: "us:aapl", market: "us", symbol: "usAAPL", code: "AAPL", name: "Apple" }]
  }, { skipUs: true });

  const stockQuoteRequest = urls.find((url) => url.includes("qt.gtimg.cn/q=") && !url.includes("usINX"));
  assert.ok(stockQuoteRequest);
  assert.match(stockQuoteRequest, /sh600000/);
  assert.doesNotMatch(stockQuoteRequest, /usAAPL/);
});
