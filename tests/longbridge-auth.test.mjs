import { strict as assert } from "node:assert";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// No package type/build step: load the extension's standalone ES module and
// give each simulated service worker its own module instance.
const source = await readFile(new URL("../scripts/longbridge-auth.js", import.meta.url));
const moduleUrl = `data:text/javascript;base64,${source.toString("base64")}`;
let instance = 0;
const newWorker = () => import(`${moduleUrl}#worker-${++instance}`);
const API_HOST = "https://openapi.longbridge.com";
const AP_HOST = "https://openapi.longbridge.cn";
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const VERIFY = "https://open.longbridge.com/device?user_code=WXYZ-1234";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function fakeStorage() {
  const state = {};
  return {
    async get(keys) {
      return Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(state, key))
        .map((key) => [key, structuredClone(state[key])]));
    },
    async set(values) { Object.assign(state, structuredClone(values)); },
    async remove(keys) { for (const key of [keys].flat()) delete state[key]; }
  };
}

function setup(t, handler) {
  let now = 1_000_000;
  const requests = [];
  const local = fakeStorage();
  const session = fakeStorage();
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { runtime: { id: EXTENSION_ID }, storage: { local, session } };
  t.after(() => {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  });
  if (!globalThis.crypto) {
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
    t.after(() => { delete globalThis.crypto; });
  }
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.ok(origin === API_HOST || origin === AP_HOST);
    const request = {
      origin,
      path: pathname,
      method: options.method,
      headers: options.headers ?? {},
      form: options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : undefined,
      json: typeof options.body === "string" ? JSON.parse(options.body) : undefined,
      signal: options.signal
    };
    requests.push(request);
    return handler(request);
  });
  return { local, session, requests, advance: (ms) => { now += ms; } };
}

function oauthError(error, status = 400) {
  return Response.json({ error, error_description: "provider details not for the extension page" }, { status });
}

function deviceResponse({ interval = 2, expires = 60, verify = VERIFY } = {}) {
  return Response.json({
    verification_uri_complete: verify, user_code: "WXYZ-1234", device_code: "private-device-code",
    interval, expires_in: expires
  });
}

function tokenResponse({ region = "us", suffix = "initial", expires = 300, refresh = true } = {}) {
  return Response.json({
    access_token: `${region}_${suffix}_access`, expires_in: expires,
    ...(refresh ? { refresh_token: `${region}_${suffix}_refresh` } : {})
  });
}

function registrationResponse(number = 1, management = true, managementOrigin = API_HOST) {
  return Response.json({
    client_id: `generated-${number}`,
    ...(management ? {
      registration_access_token: `registration-token-${number}`,
      registration_client_uri: `${managementOrigin}/oauth2/register/generated-${number}`
    } : {})
  });
}

function message(worker, name) {
  return worker.handleLongbridgeMessage(`LONGBRIDGE_${name}`);
}

async function connect(worker, clock) {
  const pending = await message(worker, "START");
  assert.equal(pending.status, "pending");
  clock.advance(pending.nextPollAt - Date.now());
  assert.deepEqual(await message(worker, "POLL"), { status: "connected" });
  return (await clock.local.get("longbridgeConnection")).longbridgeConnection.connectionId;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("uses the AP endpoint for registration, authorization and refresh when the international endpoint is unreachable", async (t) => {
  let authorized = false;
  const clock = setup(t, ({ origin, path, form }) => {
    if (origin === API_HOST) throw new TypeError("International route unreachable");
    if (path === "/oauth2/register") return registrationResponse(1, false);
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (form.grant_type === "refresh_token") return tokenResponse({ region: "ap", suffix: "refreshed" });
    return authorized ? tokenResponse({ region: "ap" }) : oauthError("authorization_pending");
  });
  const worker = await newWorker();
  const pending = await message(worker, "START");
  assert.equal(pending.status, "pending");
  assert.deepEqual(clock.requests.map(({ origin }) => origin), [API_HOST, AP_HOST, AP_HOST]);
  clock.advance(2000);
  assert.equal((await message(worker, "POLL")).nextPollAt, Date.now() + 2000);
  clock.advance(2000);
  authorized = true;
  assert.deepEqual(await message(worker, "POLL"), { status: "connected" });
  assert.equal((await worker.getLongbridgeCredentials()).origin, AP_HOST);
  assert.equal((await worker.getLongbridgeCredentials({ forceRefresh: true })).accessToken, "ap_refreshed_access");
  assert.equal(clock.requests.at(-1).origin, AP_HOST);
});

test("starts one non-trading device grant, resumes it across worker restarts and honors shared AP/US cadence", async (t) => {
  let authorized = false;
  const clock = setup(t, ({ path, headers }) => {
    if (path === "/oauth2/register") return registrationResponse();
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (!authorized) return oauthError(headers["x-dc-region"] === "ap" ? "slow_down" : "authorization_pending");
    return headers["x-dc-region"] === "us" ? tokenResponse() : oauthError("authorization_pending");
  });
  const worker = await newWorker();
  assert.equal(worker.handleLongbridgeMessage("UNRELATED_MESSAGE"), undefined);
  const waiting = {
    status: "pending", verificationUrl: VERIFY, userCode: "WXYZ-1234",
    expiresAt: 1_060_000, nextPollAt: 1_002_000
  };
  assert.deepEqual(await Promise.all([message(worker, "START"), message(worker, "START")]), [waiting, waiting]);
  assert.equal(clock.requests.length, 2);
  assert.deepEqual(clock.requests[0].json, {
    client_name: "Chrome Stock Monitor", grant_types: [DEVICE_GRANT, "refresh_token"],
    redirect_uris: [`https://${EXTENSION_ID}.chromiumapp.org/`], token_endpoint_auth_method: "none"
  });
  assert.deepEqual(clock.requests[1].form, { client_id: "generated-1" });
  assert.equal(clock.requests[1].headers["x-dc-region"], undefined);

  const restarted = await newWorker();
  assert.deepEqual(await message(restarted, "STATUS"), waiting);
  assert.deepEqual(await message(restarted, "POLL"), waiting);
  assert.equal(clock.requests.length, 2);
  clock.advance(2_000);
  const slowed = { ...waiting, nextPollAt: 1_009_000 };
  assert.deepEqual(await Promise.all([message(restarted, "POLL"), message(restarted, "POLL")]), [slowed, slowed]);
  assert.deepEqual(clock.requests.slice(2).map((request) => request.headers["x-dc-region"]).sort(), ["ap", "us"]);
  for (const poll of clock.requests.slice(2)) {
    assert.deepEqual(poll.form, { client_id: "generated-1", grant_type: DEVICE_GRANT, device_code: "private-device-code" });
  }
  clock.advance(6_999);
  assert.deepEqual(await message(restarted, "POLL"), slowed);
  assert.equal(clock.requests.length, 4);
  clock.advance(1);
  authorized = true;
  assert.deepEqual(await message(restarted, "POLL"), { status: "connected" });
  const credentials = await restarted.getLongbridgeCredentials();
  assert.deepEqual(credentials, {
    accessToken: "us_initial_access", region: "us", origin: API_HOST, connectionId: credentials.connectionId
  });
  assert.ok(credentials.connectionId);
  assert.deepEqual(await clock.local.get("longbridgeConnection"), {
    longbridgeConnection: { status: "connected", connectionId: credentials.connectionId }
  });
  assert.deepEqual(await clock.session.get("longbridgePending"), {});
});

test("rejects lookalike verification URLs and does not start polling", async (t) => {
  const clock = setup(t, ({ path }) => path === "/oauth2/register"
    ? registrationResponse()
    : deviceResponse({ verify: "https://longbridge.com.attacker.example/authorize" }));
  const worker = await newWorker();
  assert.deepEqual(await message(worker, "START"), { status: "disconnected", error: "provider" });
  assert.deepEqual(await message(worker, "POLL"), { status: "disconnected" });
  assert.equal(clock.requests.length, 2);
});

test("backs off after a connection failure and does not fetch after the device grant expires", async (t) => {
  const clock = setup(t, ({ path }) => {
    if (path === "/oauth2/register") return registrationResponse();
    if (path === "/oauth2/device/authorize") return deviceResponse({ expires: 5 });
    throw new TypeError("transport failure with sensitive provider details");
  });
  const worker = await newWorker();
  await message(worker, "START");
  clock.advance(2_000);
  assert.deepEqual(await message(worker, "POLL"), {
    status: "pending", verificationUrl: VERIFY, userCode: "WXYZ-1234", expiresAt: 1_005_000,
    nextPollAt: 1_005_000, error: "network"
  });
  clock.advance(3_000);
  assert.deepEqual(await message(await newWorker(), "POLL"), { status: "expired", error: "expired" });
  assert.deepEqual(await message(worker, "STATUS"), { status: "expired", error: "expired" });
  assert.equal(clock.requests.length, 4);
});

test("cancel wins over a late device-token response without affecting a later authorization", async (t) => {
  const receivedPoll = deferred();
  const lateToken = deferred();
  const clock = setup(t, ({ path, headers, signal }) => {
    if (path === "/oauth2/register") return registrationResponse();
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (headers["x-dc-region"] === "ap") return oauthError("authorization_pending");
    receivedPoll.resolve(signal);
    // Simulate a successful provider response already on its way at cancel time.
    return lateToken.promise;
  });
  const worker = await newWorker();
  await message(worker, "START");
  clock.advance(2_000);
  const polling = message(worker, "POLL");
  const signal = await receivedPoll.promise;
  assert.deepEqual(await message(worker, "CANCEL"), { status: "disconnected" });
  assert.equal(signal.aborted, true);
  const pending = await message(worker, "START");
  lateToken.resolve(tokenResponse());
  await polling;
  assert.deepEqual(await message(worker, "STATUS"), pending);
  assert.equal(await worker.getLongbridgeCredentials(), null);
  assert.equal(clock.requests.filter((request) => request.path === "/oauth2/register").length, 1);
});

test("access denial on either data center stops polling even while the other response is pending", async (t) => {
  const sibling = deferred();
  const clock = setup(t, ({ path, headers, signal }) => {
    if (path === "/oauth2/register") return registrationResponse();
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (headers["x-dc-region"] === "us") return oauthError("access_denied");
    signal.addEventListener("abort", () => sibling.resolve(oauthError("authorization_pending")), { once: true });
    return sibling.promise;
  });
  const worker = await newWorker();
  await message(worker, "START");
  clock.advance(2_000);
  assert.deepEqual(await message(worker, "POLL"), { status: "disconnected", error: "denied" });
  assert.deepEqual(await message(worker, "POLL"), { status: "disconnected" });
  assert.equal(clock.requests.length, 4);
});

test("refresh is shared and preserves the generation and refresh credential until a permanent rejection", async (t) => {
  let refreshes = 0;
  const clock = setup(t, ({ path, headers, form }) => {
    if (path === "/oauth2/register") return registrationResponse();
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (form.grant_type === DEVICE_GRANT) {
      return headers["x-dc-region"] === "us" ? tokenResponse({ expires: 1 }) : oauthError("authorization_pending");
    }
    assert.deepEqual(form, { grant_type: "refresh_token", client_id: "generated-1", refresh_token: "us_initial_refresh" });
    assert.equal(headers["x-dc-region"], "us");
    if (++refreshes === 1) return tokenResponse({ suffix: "refreshed", refresh: false });
    if (refreshes === 2) return oauthError("temporarily_unavailable", 503);
    return oauthError("invalid_grant");
  });
  const worker = await newWorker();
  const connectionId = await connect(worker, clock);
  clock.advance(1_000);
  const refreshed = { accessToken: "us_refreshed_access", region: "us", origin: API_HOST, connectionId };
  assert.deepEqual(await Promise.all([
    worker.getLongbridgeCredentials({ connectionId }), worker.getLongbridgeCredentials({ forceRefresh: true })
  ]), [refreshed, refreshed]);
  assert.equal(refreshes, 1);
  await clock.local.set({ longbridgeExtended: { connectionId, quotes: {} } });
  assert.equal(await worker.getLongbridgeCredentials({ forceRefresh: true, connectionId }), null);
  assert.deepEqual(await message(worker, "STATUS"), { status: "connected" });
  assert.deepEqual(await worker.getLongbridgeCredentials(), refreshed);
  assert.equal(await worker.getLongbridgeCredentials({ forceRefresh: true, connectionId }), null);
  assert.deepEqual(await message(worker, "STATUS"), { status: "expired" });
  assert.deepEqual(await clock.local.get(["longbridgeExtended", "longbridgeTokens"]), {});
});

test("disconnect clears local data before revocation and stale refresh or expiry cannot affect a reconnect", async (t) => {
  const refreshRequest = deferred();
  const refreshResponse = deferred();
  const revokeRequest = deferred();
  const revokeResponse = deferred();
  let registrations = 0;
  const clock = setup(t, (request) => {
    const { path, headers, form, method } = request;
    if (path === "/oauth2/register") return registrationResponse(++registrations, true, "https://openapi.longbridge.cn");
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (method === "DELETE") {
      revokeRequest.resolve(request);
      return revokeResponse.promise;
    }
    if (form.grant_type === "refresh_token") {
      refreshRequest.resolve(request);
      return refreshResponse.promise;
    }
    return headers["x-dc-region"] === "ap"
      ? tokenResponse({ region: "ap", suffix: form.client_id }) : oauthError("authorization_pending");
  });
  const worker = await newWorker();
  const oldId = await connect(worker, clock);
  await clock.local.set({ longbridgeExtended: { connectionId: oldId, quotes: {} } });
  const refreshing = worker.getLongbridgeCredentials({ forceRefresh: true, connectionId: oldId });
  const refresh = await refreshRequest.promise;
  const disconnecting = message(worker, "DISCONNECT");
  const revoke = await revokeRequest.promise;
  assert.equal(revoke.origin, "https://openapi.longbridge.cn");
  assert.equal(revoke.path, "/oauth2/register/generated-1");
  assert.equal(revoke.headers.Authorization, "Bearer registration-token-1");
  assert.equal(refresh.signal.aborted, true);
  assert.deepEqual(await message(worker, "STATUS"), { status: "disconnected" });
  assert.deepEqual(await clock.local.get(["longbridgeExtended", "longbridgeTokens"]), {});

  const newId = await connect(worker, clock);
  assert.notEqual(newId, oldId);
  refreshResponse.resolve(tokenResponse({ region: "ap", suffix: "stale" }));
  assert.equal(await refreshing, null);
  revokeResponse.resolve(new Response(null, { status: 204 }));
  assert.deepEqual(await disconnecting, { status: "connected" });
  assert.equal(await worker.expireLongbridgeConnection(oldId), false);
  assert.deepEqual(await worker.getLongbridgeCredentials(), {
    accessToken: "ap_generated-2_access", region: "ap", origin: API_HOST, connectionId: newId
  });
  assert.equal(await worker.expireLongbridgeConnection(newId), true);
  assert.equal(await worker.getLongbridgeCredentials(), null);
});

test("revokes the routed token when management is unavailable and sanitizes revocation failure", async (t) => {
  const clock = setup(t, ({ path, headers, form }) => {
    if (path === "/oauth2/register") return registrationResponse(1, false);
    if (path === "/oauth2/device/authorize") return deviceResponse();
    if (path === "/oauth2/token") return headers["x-dc-region"] === "us" ? tokenResponse() : oauthError("authorization_pending");
    assert.equal(path, "/oauth2/revoke");
    assert.equal(headers["x-dc-region"], "us");
    assert.deepEqual(form, { client_id: "generated-1", token: "us_initial_refresh", token_type_hint: "refresh_token" });
    return oauthError("server_error", 500);
  });
  const worker = await newWorker();
  await connect(worker, clock);
  assert.deepEqual(await message(worker, "DISCONNECT"), { status: "disconnected", error: "revoke" });
  assert.equal(await worker.getLongbridgeCredentials(), null);
  assert.equal(clock.requests.filter((request) => request.path === "/oauth2/revoke").length, 1);
});
