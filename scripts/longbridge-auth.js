const API_ORIGIN = "https://openapi.longbridge.com";
const CN_ORIGIN = "https://openapi.longbridge.cn";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const REGIONS = ["ap", "us"];
const CONNECTION = "longbridgeConnection";
const REGISTRATION = "longbridgeRegistration";
const TOKENS = "longbridgeTokens";
const PENDING = "longbridgePending";
const EXTENDED = "longbridgeExtended";
const CLIENT_NAME = "Chrome Stock Monitor";

// Serialize state changes, not provider requests. An aborted request may still
// complete, so every request must still own its flight before committing state.
let storageTail = Promise.resolve();
const flights = new Map();

function withStorage(action) {
  const result = storageTail.then(action);
  storageTail = result.catch(() => {});
  return result;
}

function launch(kind, action) {
  const flight = { controller: new AbortController() };
  flights.set(kind, flight);
  flight.result = action(flight).finally(() => {
    if (flights.get(kind) === flight) flights.delete(kind);
  });
  return flight;
}

function abort(kind) {
  const flight = flights.get(kind);
  flights.delete(kind);
  flight?.controller.abort();
}

function string(value) {
  return typeof value === "string" && value.length ? value : undefined;
}

function duration(seconds, fallback) {
  return (Number.isSafeInteger(seconds) && seconds > 0 ? seconds : fallback) * 1000;
}

function httpsUrl(value) {
  if (!string(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

function verificationUrl(value) {
  const url = httpsUrl(value);
  return url && ["longbridge.com", "longbridge.cn"].some(
    (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`)
  ) ? url.href : undefined;
}

function registrationUri(value) {
  const url = httpsUrl(value);
  // RFC 7592 requires using the management URI returned by the server.
  return url && [API_ORIGIN, CN_ORIGIN].includes(url.origin) ? url.href : undefined;
}

function regionOf(credential, fallback) {
  if (credential?.startsWith("us_")) return "us";
  if (credential?.startsWith("ap_")) return "ap";
  return fallback;
}

async function request(url, { method = "POST", headers, body, signal, readJson = true }) {
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(url, {
      method, headers, body, credentials: "omit", redirect: "error", cache: "no-store",
      signal: requestSignal
    });
  } catch {
    return { error: "network" };
  }
  let data;
  if (readJson) {
    try {
      data = await response.json();
    } catch {
      if (requestSignal.aborted) return { error: "network" };
      // Status is still useful when an OAuth server returns a non-JSON error.
    }
  }
  return { ok: response.ok, status: response.status, data };
}

function postForm(endpoint, params, { signal, region, origin = API_ORIGIN, readJson = true } = {}) {
  return request(`${origin}/oauth2/${endpoint}`, {
    headers: region ? { "x-dc-region": region } : undefined,
    body: new URLSearchParams(params), signal, readJson
  });
}

async function register(signal) {
  let origin = API_ORIGIN;
  const body = JSON.stringify({
    client_name: CLIENT_NAME,
    // Required by Longbridge's registration endpoint; device flow never redirects here.
    redirect_uris: [`https://${chrome.runtime.id}.chromiumapp.org/`],
    grant_types: [DEVICE_GRANT, "refresh_token"],
    token_endpoint_auth_method: "none"
  });
  const postRegistration = () => request(`${origin}/oauth2/register`, {
    headers: { "Content-Type": "application/json" }, body, signal
  });
  let response = await postRegistration();
  if (response.error === "network" && !signal.aborted) {
    origin = CN_ORIGIN;
    response = await postRegistration();
  }
  const clientId = string(response.data?.client_id);
  if (!response.ok || !clientId) return { error: response.error ?? "provider" };
  const uri = registrationUri(response.data.registration_client_uri);
  const accessToken = string(response.data.registration_access_token);
  return { registration: { clientId, origin, ...(uri && accessToken && { uri, accessToken }) } };
}

function publicPending(pending) {
  return {
    status: "pending",
    verificationUrl: pending.verificationUrl,
    ...(pending.userCode && { userCode: pending.userCode }),
    expiresAt: pending.expiresAt,
    nextPollAt: Math.min(pending.expiresAt, pending.nextPollAt)
  };
}

async function clearExpiredPending() {
  abort("poll");
  // Keep only an expiry marker so a reopened page can report what happened.
  await chrome.storage.session.set({ [PENDING]: { expired: true } });
  return { status: "expired", error: "expired" };
}

// Must run inside withStorage. Return the private pending record separately
// from the shape that goes through runtime messaging.
async function readState() {
  const [{ [CONNECTION]: connection }, { [PENDING]: pending }] = await Promise.all([
    chrome.storage.local.get(CONNECTION),
    chrome.storage.session.get(PENDING)
  ]);
  const status = connection?.status ?? "disconnected";
  if (status === "connected" || !pending) return { result: { status } };
  if (pending.expired) return { result: { status: "expired", error: "expired" } };
  if (pending.expiresAt <= Date.now()) return { result: await clearExpiredPending() };
  return { result: publicPending(pending), pending };
}

async function status() {
  return (await withStorage(readState)).result;
}

async function requestDevice(flight, registration) {
  const { signal } = flight.controller;
  let error;
  if (!registration) {
    ({ registration, error } = await register(signal));
    if (registration) {
      const active = await withStorage(async () => {
        if (flights.get("start") !== flight) return false;
        await chrome.storage.local.set({ [REGISTRATION]: registration });
        return true;
      });
      if (!active || signal.aborted) return status();
    }
  }
  let origin = registration?.origin ?? API_ORIGIN;
  const authorize = () => postForm("device/authorize", { client_id: registration.clientId }, { signal, origin });
  let response = registration ? await authorize() : { error };
  if (registration && response.error === "network" && origin === API_ORIGIN && !signal.aborted) {
    origin = CN_ORIGIN;
    response = await authorize();
  }
  return withStorage(async () => {
    if (flights.get("start") !== flight) return (await readState()).result;
    const data = response.data;
    const deviceCode = string(data?.device_code);
    const url = verificationUrl(data?.verification_uri_complete) ?? verificationUrl(data?.verification_uri);
    if (!response.ok || !deviceCode || !url) {
      if (data?.error === "invalid_client") await chrome.storage.local.remove(REGISTRATION);
      return { ...(await readState()).result, error: response.error ?? "provider" };
    }
    const now = Date.now();
    const interval = duration(data.interval, 5);
    const pending = {
      clientId: registration.clientId, origin, deviceCode, verificationUrl: url,
      userCode: string(data.user_code) ?? "",
      expiresAt: now + duration(data.expires_in, 300),
      nextPollAt: now + interval, interval
    };
    await chrome.storage.session.set({ [PENDING]: pending });
    return publicPending(pending);
  });
}

async function start() {
  const { result, flight } = await withStorage(async () => {
    const state = await readState();
    if (state.pending || state.result.status === "connected") return state;
    const current = flights.get("start");
    if (current) return { flight: current };
    const { [REGISTRATION]: registration } = await chrome.storage.local.get(REGISTRATION);
    return { flight: launch("start", (job) => requestDevice(job, registration)) };
  });
  return flight ? flight.result : result;
}

function parseToken(data, fallbackRegion, origin, previousRefreshToken) {
  const accessToken = string(data?.access_token);
  if (!accessToken) return null;
  const region = regionOf(accessToken, fallbackRegion);
  return {
    accessToken,
    refreshToken: string(data.refresh_token) ?? previousRefreshToken ?? null,
    region,
    origin: region === "us" ? API_ORIGIN : origin,
    expiresAt: Date.now() + duration(data.expires_in, 3600)
  };
}

async function pollRegion(pending, region, signal) {
  // The mainland access point routes to AP only, even with a US region header.
  const origin = region === "us" ? API_ORIGIN : pending.origin ?? API_ORIGIN;
  const response = await postForm("token", {
    client_id: pending.clientId,
    grant_type: DEVICE_GRANT,
    device_code: pending.deviceCode
  }, { signal, region, origin });
  if (response.ok) {
    const token = parseToken(response.data, region, origin);
    if (token) return { token };
  }
  switch (response.data?.error) {
    case "authorization_pending": return {};
    case "slow_down": return { slowDown: true };
    case "access_denied": return { terminal: "denied" };
    case "expired_token": return { terminal: "expired" };
    case "invalid_client": return { terminal: "provider", invalidClient: true };
    case "invalid_grant": return { terminal: "provider" };
    default: return { error: response.error ?? "provider" };
  }
}

function pollRegions(pending, signal) {
  return new Promise((resolve, reject) => {
    const completed = [];
    for (const region of REGIONS) {
      pollRegion(pending, region, signal).then((outcome) => {
        if (outcome.token || outcome.terminal) {
          resolve([outcome]);
        } else {
          completed.push(outcome);
          if (completed.length === REGIONS.length) resolve(completed);
        }
      }, reject);
    }
  });
}

async function requestPoll(flight, pending) {
  const outcomes = Date.now() < pending.expiresAt
    ? await pollRegions(pending, flight.controller.signal)
    : [{ terminal: "expired" }];
  flight.controller.abort(); // Only the first definitive response matters.
  return withStorage(async () => {
    if (flights.get("poll") !== flight) return (await readState()).result;
    const now = Date.now();
    const first = outcomes[0];
    if (now >= pending.expiresAt || first.terminal === "expired") return clearExpiredPending();
    if (first.token) {
      const connectionId = crypto.randomUUID();
      await chrome.storage.local.remove(EXTENDED);
      await chrome.storage.local.set({
        [TOKENS]: { ...first.token, clientId: pending.clientId, connectionId },
        [CONNECTION]: { status: "connected", connectionId }
      });
      await chrome.storage.session.remove(PENDING);
      return { status: "connected" };
    }
    if (first.terminal) {
      await chrome.storage.session.remove(PENDING);
      if (first.invalidClient) await chrome.storage.local.remove(REGISTRATION);
      return { ...(await readState()).result, error: first.terminal };
    }
    const slowDown = outcomes.some((outcome) => outcome.slowDown);
    const networkError = outcomes.every((outcome) => outcome.error === "network");
    const interval = Math.max(
      pending.interval + (slowDown ? 5_000 : 0),
      pending.interval * (networkError ? 2 : 1)
    );
    const next = { ...pending, interval, nextPollAt: now + interval };
    await chrome.storage.session.set({ [PENDING]: next });
    const result = publicPending(next);
    if (outcomes.every((outcome) => outcome.error)) {
      result.error = outcomes.some((outcome) => outcome.error === "provider") ? "provider" : "network";
    }
    return result;
  });
}

async function poll() {
  const { result, flight } = await withStorage(async () => {
    const state = await readState();
    const { pending } = state;
    if (!pending) return state;
    const current = flights.get("poll");
    if (current) return { flight: current };
    const now = Date.now();
    if (now < pending.nextPollAt) return state;
    // Lease this polling slot before fetch so a restarted worker won't poll
    // again sooner than the minimum interval, even if no reply was persisted.
    await chrome.storage.session.set({ [PENDING]: { ...pending, nextPollAt: now + pending.interval } });
    return { flight: launch("poll", (job) => requestPoll(job, pending)) };
  });
  return flight ? flight.result : result;
}

async function cancel() {
  return withStorage(async () => {
    abort("start");
    abort("poll");
    await chrome.storage.session.remove(PENDING);
    return (await readState()).result;
  });
}

async function revoke(registration, token) {
  if (registration?.uri) {
    const response = await request(registration.uri, {
      method: "DELETE", headers: { Authorization: `Bearer ${registration.accessToken}` }, readJson: false
    });
    if (response.ok || response.status === 404) return true;
    // Fall back to token revocation only if client deletion is unsupported.
    if (!token || ![405, 501].includes(response.status)) return false;
  }
  if (!token) return true;
  const credential = token.refreshToken ?? token.accessToken;
  const response = await postForm("revoke", {
    client_id: token.clientId,
    token: credential,
    token_type_hint: token.refreshToken ? "refresh_token" : "access_token"
  }, { region: regionOf(credential, token.region), origin: token.origin, readJson: false });
  return response.ok === true;
}

async function disconnect() {
  const { registration, token } = await withStorage(async () => {
    abort("start");
    abort("poll");
    abort("refresh");
    const { [REGISTRATION]: registration, [TOKENS]: token } = await chrome.storage.local.get([REGISTRATION, TOKENS]);
    await chrome.storage.session.remove(PENDING);
    await chrome.storage.local.remove([REGISTRATION, TOKENS, EXTENDED]);
    await chrome.storage.local.set({ [CONNECTION]: { status: "disconnected" } });
    return { registration, token };
  });
  const revoked = await revoke(registration, token);
  const result = await status();
  return revoked ? result : { ...result, error: "revoke" };
}

export function handleLongbridgeMessage(type) {
  let action;
  switch (type) {
    case "LONGBRIDGE_STATUS": action = status; break;
    case "LONGBRIDGE_START": action = start; break;
    case "LONGBRIDGE_POLL": action = poll; break;
    case "LONGBRIDGE_CANCEL": action = cancel; break;
    case "LONGBRIDGE_DISCONNECT": action = disconnect; break;
    default: return undefined;
  }
  return action().catch(() => ({ status: "disconnected", error: "provider" }));
}

function credentials(token) {
  return {
    accessToken: token.accessToken, region: token.region,
    origin: token.origin ?? API_ORIGIN, connectionId: token.connectionId
  };
}

// Must run inside withStorage, after checking the connectionId.
async function markConnectionExpired() {
  abort("refresh");
  await chrome.storage.session.remove(PENDING);
  await chrome.storage.local.remove([TOKENS, EXTENDED]);
  await chrome.storage.local.set({ [CONNECTION]: { status: "expired" } });
}

export function expireLongbridgeConnection(connectionId) {
  if (!connectionId) return Promise.resolve(false);
  return withStorage(async () => {
    const { [CONNECTION]: connection } = await chrome.storage.local.get(CONNECTION);
    if (connection?.status !== "connected" || connection.connectionId !== connectionId) return false;
    await markConnectionExpired();
    return true;
  });
}

async function refresh(flight, token) {
  const signal = flight.controller.signal;
  const region = regionOf(token.refreshToken, token.region);
  let origin = region === "us" ? API_ORIGIN : token.origin ?? API_ORIGIN;
  const renew = () => postForm("token", {
    grant_type: "refresh_token", client_id: token.clientId, refresh_token: token.refreshToken
  }, { signal, region, origin });
  let response = await renew();
  if (response.error === "network" && region === "ap" && origin === API_ORIGIN && !signal.aborted) {
    origin = CN_ORIGIN;
    response = await renew();
  }
  return withStorage(async () => {
    if (flights.get("refresh") !== flight) return null;
    const { [CONNECTION]: connection } = await chrome.storage.local.get(CONNECTION);
    if (connection?.status !== "connected" || connection.connectionId !== token.connectionId) return null;
    if (!response.ok) {
      const error = response.data?.error;
      if (["invalid_grant", "invalid_client", "invalid_token", "expired_token"].includes(error)) {
        if (error === "invalid_client") await chrome.storage.local.remove(REGISTRATION);
        await markConnectionExpired();
      }
      return null;
    }
    const replacement = parseToken(response.data, region, origin, token.refreshToken);
    if (!replacement) return null;
    const next = { ...token, ...replacement };
    await chrome.storage.local.set({ [TOKENS]: next });
    return credentials(next);
  });
}

export async function getLongbridgeCredentials({ forceRefresh = false, connectionId } = {}) {
  const { result, flight } = await withStorage(async () => {
    const { [CONNECTION]: connection, [TOKENS]: token } = await chrome.storage.local.get([CONNECTION, TOKENS]);
    if (connection?.status !== "connected" || !token || token.connectionId !== connection.connectionId ||
        (connectionId !== undefined && connectionId !== connection.connectionId)) return { result: null };
    const current = flights.get("refresh");
    if (current) return { flight: current };
    if (!forceRefresh && Date.now() < token.expiresAt) return { result: credentials(token) };
    if (!token.refreshToken) {
      await markConnectionExpired();
      return { result: null };
    }
    return { flight: launch("refresh", (job) => refresh(job, token)) };
  });
  return flight ? flight.result : result;
}
