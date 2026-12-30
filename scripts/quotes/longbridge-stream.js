const SOCKET_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const QUOTE_COMMAND = 11;
const AUTH_COMMAND = 2;

function encodeVarint(value) {
  let number = BigInt(value);
  const bytes = [];
  while (number > 0x7fn) {
    bytes.push(Number(number & 0x7fn) | 0x80);
    number >>= 7n;
  }
  bytes.push(Number(number));
  return bytes;
}

function encodeBytesField(field, value) {
  const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(value);
  return Uint8Array.from([
    ...encodeVarint((field << 3) | 2),
    ...encodeVarint(bytes.byteLength),
    ...bytes
  ]);
}

function joinBytes(...parts) {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function encodeAuthRequest(otp) {
  const metadata = encodeBytesField(2, joinBytes(
    encodeBytesField(1, "need_over_night_quote"),
    encodeBytesField(2, "true")
  ));
  return joinBytes(encodeBytesField(1, otp), metadata);
}

export function encodeQuoteRequest(symbols) {
  return joinBytes(...symbols.map((symbol) => encodeBytesField(1, symbol)));
}

function decodeVarint(bytes, start) {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  while (offset < bytes.length && shift < 70n) {
    const byte = bytes[offset++];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value, offset };
    shift += 7n;
  }
  throw new Error("Invalid Longbridge protobuf varint");
}

function decodeFields(bytes, visit) {
  let offset = 0;
  while (offset < bytes.length) {
    const tag = decodeVarint(bytes, offset);
    offset = tag.offset;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (!field) throw new Error("Invalid Longbridge protobuf field");
    if (wireType === 0) {
      const decoded = decodeVarint(bytes, offset);
      offset = decoded.offset;
      visit(field, Number(decoded.value), wireType);
    } else if (wireType === 2) {
      const length = decodeVarint(bytes, offset);
      offset = length.offset;
      const size = Number(length.value);
      if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length) {
        throw new Error("Invalid Longbridge protobuf length");
      }
      visit(field, bytes.subarray(offset, offset + size), wireType);
      offset += size;
    } else {
      throw new Error(`Unsupported Longbridge protobuf wire type ${wireType}`);
    }
  }
}

function decodeText(bytes) {
  return new TextDecoder().decode(bytes);
}

function decodePrePostQuote(bytes) {
  const quote = {};
  decodeFields(bytes, (field, value, wireType) => {
    if (wireType !== 2) return;
    if (field === 1) quote.last_done = decodeText(value);
    else if (field === 4) quote.turnover = decodeText(value);
    else if (field === 5) quote.high = decodeText(value);
    else if (field === 6) quote.low = decodeText(value);
    else if (field === 7) quote.prev_close = decodeText(value);
  });
  // Re-parse timestamps as varints (field 2) in a second pass to keep wire types explicit.
  decodeFields(bytes, (field, value, wireType) => {
    if (field === 2 && wireType === 0) quote.timestamp = value;
  });
  return quote;
}

function decodeSecurityQuote(bytes) {
  const quote = {};
  decodeFields(bytes, (field, value, wireType) => {
    if (wireType === 2) {
      if (field === 1) quote.symbol = decodeText(value);
      else if (field === 2) quote.last_done = decodeText(value);
      else if (field === 3) quote.prev_close = decodeText(value);
      else if (field === 4) quote.open = decodeText(value);
      else if (field === 5) quote.high = decodeText(value);
      else if (field === 6) quote.low = decodeText(value);
      else if (field === 9) quote.turnover = decodeText(value);
      else if (field === 11) quote.pre_market_quote = decodePrePostQuote(value);
      else if (field === 12) quote.post_market_quote = decodePrePostQuote(value);
      else if (field === 13) quote.over_night_quote = decodePrePostQuote(value);
    } else if (wireType === 0) {
      if (field === 7) quote.timestamp = value;
      else if (field === 8) quote.volume = value;
      else if (field === 10) quote.trade_status = value;
    }
  });
  return quote;
}

export function decodeQuoteResponse(bytes) {
  const quotes = [];
  decodeFields(bytes, (field, value, wireType) => {
    if (field === 1 && wireType === 2) quotes.push(decodeSecurityQuote(value));
  });
  return quotes;
}

function parsePacket(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 5) throw new Error("Truncated Longbridge response packet");
  const flags = bytes[0];
  const type = flags & 0x0f;
  if (type !== 2 && type !== 3) throw new Error("Unexpected Longbridge packet type");
  const command = bytes[1];
  const response = type === 2;
  const headerLength = response ? 10 : 5;
  if (bytes.length < headerLength) throw new Error("Truncated Longbridge response packet");
  const requestId = response
    ? new DataView(bytes.buffer, bytes.byteOffset + 2, 4).getUint32(0, false)
    : 0;
  const status = response ? bytes[6] : 0;
  const lengthOffset = response ? 7 : 2;
  const length = (bytes[lengthOffset] << 16) | (bytes[lengthOffset + 1] << 8) | bytes[lengthOffset + 2];
  const bodyOffset = lengthOffset + 3;
  const tail = flags & 0x10 ? 24 : 0;
  if (length > MAX_RESPONSE_BYTES || bodyOffset + length + tail > bytes.length) {
    throw new Error("Invalid Longbridge response packet length");
  }
  return { type, command, requestId, status, gzip: Boolean(flags & 0x20), body: bytes.subarray(bodyOffset, bodyOffset + length) };
}

async function unpackPacket(data) {
  const packet = parsePacket(data);
  if (!packet.gzip) return packet;
  if (typeof DecompressionStream !== "function") throw new Error("Compressed Longbridge response is unsupported");
  const decompressed = new Blob([packet.body]).stream().pipeThrough(new DecompressionStream("gzip"));
  packet.body = new Uint8Array(await new Response(decompressed).arrayBuffer());
  return packet;
}

function encodeRequest(command, requestId, body, timeoutMs = SOCKET_TIMEOUT_MS) {
  const packet = new Uint8Array(11 + body.byteLength);
  const view = new DataView(packet.buffer);
  packet[0] = 1;
  packet[1] = command;
  view.setUint32(2, requestId, false);
  view.setUint16(6, timeoutMs, false);
  packet[8] = body.byteLength >> 16;
  packet[9] = body.byteLength >> 8;
  packet[10] = body.byteLength;
  packet.set(body, 11);
  return packet;
}

function socketEndpoint(origin) {
  const hostname = new URL(origin).hostname;
  if (hostname !== "openapi.longbridge.com" && hostname !== "openapi.longbridge.cn") {
    throw new Error("Unsupported Longbridge quote endpoint");
  }
  return `wss://${hostname.replace(/^openapi\./, "openapi-quote.")}/v2?version=1&codec=1&platform=9`;
}

async function getSocketOtp({ accessToken, region, origin }) {
  const response = await fetch(`${origin}/v1/socket/token`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-dc-region": region
    },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(SOCKET_TIMEOUT_MS)
  }).catch(() => null);
  if (!response) return { error: "unavailable" };
  if (response.status === 401) return { error: "unauthorized" };
  if (response.status === 429) return { error: "rate", backoff: 30000 };
  const payload = await response.json().catch(() => null);
  if (!response.ok || Number(payload?.code) !== 0 || !payload?.data?.otp) {
    return { error: response.status === 403 ? "permission" : "unavailable" };
  }
  return { otp: payload.data.otp };
}

export async function fetchLongbridgeRealtimeQuotes(symbols, credentials) {
  const { otp, error, backoff } = await getSocketOtp(credentials);
  if (error) return { error, backoff };

  return new Promise((resolve) => {
    let socket;
    let settled = false;
    let timeout;
    let requestId = 0;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000);
      resolve(result);
    };
    const armTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish({ error: "unavailable" }), SOCKET_TIMEOUT_MS);
    };
    try {
      socket = new WebSocket(socketEndpoint(credentials.origin));
      socket.binaryType = "arraybuffer";
    } catch {
      resolve({ error: "unavailable" });
      return;
    }
    socket.onerror = () => finish({ error: "unavailable" });
    socket.onclose = (event) => {
      if (!settled) finish({ error: event.code === 4401 ? "unauthorized" : "unavailable" });
    };
    socket.onopen = () => {
      armTimeout();
      socket.send(encodeRequest(AUTH_COMMAND, ++requestId, encodeAuthRequest(otp)));
    };
    socket.onmessage = async (event) => {
      try {
        const packet = await unpackPacket(event.data);
        if (packet.type === 3 && packet.command === 0) {
          finish({ error: "unavailable" });
          return;
        }
        if (packet.type !== 2) return;
        if (packet.status === 5) {
          finish({ error: packet.command === AUTH_COMMAND ? "unauthorized" : "permission" });
          return;
        }
        if (packet.status !== 0) {
          finish({ error: "unavailable" });
          return;
        }
        if (packet.command === AUTH_COMMAND && packet.requestId === 1) {
          armTimeout();
          socket.send(encodeRequest(QUOTE_COMMAND, ++requestId, encodeQuoteRequest(symbols)));
          return;
        }
        if (packet.command === QUOTE_COMMAND && packet.requestId === 2) {
          finish({ rows: new Map(decodeQuoteResponse(packet.body).map((quote) => [quote.symbol, quote])) });
        }
    } catch {
      finish({ error: "unavailable" });
    }
  };
});
}
