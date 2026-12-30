import test from "node:test";
import assert from "node:assert/strict";
import { decodeQuoteResponse, encodeQuoteRequest, fetchLongbridgeRealtimeQuotes } from "../scripts/quotes/longbridge-stream.js";

function varint(value) {
  let number = BigInt(value);
  const bytes = [];
  while (number > 127n) {
    bytes.push(Number(number & 127n) | 128);
    number >>= 7n;
  }
  bytes.push(Number(number));
  return bytes;
}

function stringField(field, text) {
  const value = [...new TextEncoder().encode(text)];
  return [...varint((field << 3) | 2), ...varint(value.length), ...value];
}

function varintField(field, value) {
  return [...varint(field << 3), ...varint(value)];
}

function bytesField(field, value) {
  return [...varint((field << 3) | 2), ...varint(value.length), ...value];
}

function quoteResponse(symbol, timestamp, overnight = false) {
  const pre = [...stringField(1, "101.25"), ...varintField(2, timestamp), ...stringField(7, "100.00")];
  const quote = [
    ...stringField(1, symbol), ...stringField(2, "101.25"), ...stringField(3, "100.00"),
    ...varintField(7, timestamp), ...bytesField(11, pre)
  ];
  if (overnight) quote.push(...bytesField(13, pre));
  return Uint8Array.from(bytesField(1, quote));
}

function responsePacket(command, requestId, status, body = new Uint8Array()) {
  const bytes = new Uint8Array(10 + body.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 2;
  bytes[1] = command;
  view.setUint32(2, requestId, false);
  bytes[6] = status;
  bytes[7] = body.length >> 16;
  bytes[8] = body.length >> 8;
  bytes[9] = body.length;
  bytes.set(body, 10);
  return bytes.buffer;
}

function decodeRequest(packet) {
  const bytes = new Uint8Array(packet);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = (bytes[8] << 16) | (bytes[9] << 8) | bytes[10];
  return { command: bytes[1], requestId: view.getUint32(2, false), body: bytes.subarray(11, 11 + size) };
}

function installSocketMock(t, { overnight = true, authStatus = 0 } = {}) {
  const OriginalWebSocket = globalThis.WebSocket;
  const socketRequests = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      queueMicrotask(() => {
        this.readyState = MockWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(packet) {
      const request = decodeRequest(packet);
      socketRequests.push(request);
      if (request.command === 2) {
        queueMicrotask(() => this.onmessage?.({ data: responsePacket(2, request.requestId, authStatus) }));
      } else if (request.command === 11) {
        queueMicrotask(() => this.onmessage?.({ data: responsePacket(11, request.requestId, 0, quoteResponse("NVDA.US", 1798579500, overnight)) }));
      }
    }

    close() {
      this.readyState = MockWebSocket.CLOSED;
    }
  }
  globalThis.WebSocket = MockWebSocket;
  t.after(() => { globalThis.WebSocket = OriginalWebSocket; });
  return { socketRequests };
}

test("encodes repeated quote symbols as protobuf field 1", () => {
  const decoded = decodeQuoteResponse(quoteResponse("NVDA.US", 1798579500, true));
  assert.equal(decoded[0].symbol, "NVDA.US");
  assert.equal(decoded[0].timestamp, 1798579500);
  assert.equal(decoded[0].pre_market_quote.last_done, "101.25");
  assert.equal(decoded[0].over_night_quote.timestamp, 1798579500);
  assert.deepEqual([...encodeQuoteRequest(["NVDA.US", "BRK.B.US"])], [
    ...stringField(1, "NVDA.US"), ...stringField(1, "BRK.B.US")
  ]);
});

test("authenticates over the official quote WebSocket with overnight enabled and fetches live quotes", async (t) => {
  const { socketRequests } = installSocketMock(t);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "https://openapi.longbridge.cn/v1/socket/token");
    assert.equal(init.headers.Authorization, "Bearer test-token");
    assert.equal(init.headers["x-dc-region"], "ap");
    return Response.json({ code: 0, data: { otp: "one-time-password" } });
  });
  const result = await fetchLongbridgeRealtimeQuotes(["NVDA.US"], {
    origin: "https://openapi.longbridge.cn", region: "ap", accessToken: "test-token"
  });
  assert.equal(result.error, undefined);
  const authBody = new TextDecoder().decode(socketRequests[0].body);
  assert.match(authBody, /need_over_night_quote/);
  assert.match(authBody, /true/);
  assert.deepEqual([...decodeQuoteResponse(quoteResponse("NVDA.US", 1798579500, true))].map((quote) => quote.symbol), ["NVDA.US"]);
  assert.equal(result.rows.get("NVDA.US").over_night_quote.last_done, "101.25");
});

test("maps WebSocket authentication rejection to token renewal", async (t) => {
  installSocketMock(t, { authStatus: 5 });
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, data: { otp: "expired-otp" } }));
  const result = await fetchLongbridgeRealtimeQuotes(["NVDA.US"], {
    origin: "https://openapi.longbridge.com", region: "us", accessToken: "test-token"
  });
  assert.equal(result.error, "unauthorized");
});

test("maps socket-token rate limiting without opening a WebSocket", async (t) => {
  const { socketRequests } = installSocketMock(t);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429 }));
  const result = await fetchLongbridgeRealtimeQuotes(["NVDA.US"], {
    origin: "https://openapi.longbridge.com", region: "us", accessToken: "test-token"
  });
  assert.deepEqual(result, { error: "rate", backoff: 30000 });
  assert.deepEqual(socketRequests, []);
});
