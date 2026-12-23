import { getLang, initI18n } from "./i18n.js";
import { encode } from "./vendor/uqr-0.1.3.mjs";

const copy = {
  zh: {
    pageTitle: "连接长桥 · 股票监控",
    navigation: "股票监控",
    back: "返回美股监控",
    market: "美股扩展行情",
    title: "连接长桥",
    intro: "连接后可查看美股盘前、盘后及夜盘行情。你也可以跳过授权，继续使用普通行情。",
    qr: "长桥授权二维码",
    codeLabel: "你的授权码",
    codeHint: "在长桥页面核对授权码，或在提示时手动输入。",
    openOfficial: "打开长桥官方授权页",
    expiresIn: "授权码剩余有效时间：",
    start: "连接长桥",
    retry: "重试",
    starting: "正在发起授权…",
    checking: "正在检查…",
    cancel: "取消授权",
    canceling: "正在取消…",
    disconnect: "断开长桥",
    disconnecting: "正在断开…",
    quoteHelp: "查看长桥行情权限说明 ↗",
    privacyTitle: "仅授权行情访问",
    privacyBody: "仅在长桥官方页面登录。本扩展不接收你的登录凭据，也不会下单。",
    states: {
      checking: ["正在检查", "正在检查授权状态", "请稍候…"],
      unavailable: ["状态未知", "无法检查授权状态", "请重试。"],
      disconnected: ["未连接", "授权长桥行情", "开始后会显示二维码和授权码，不会自动打开长桥网页。"],
      pending: ["等待授权", "在长桥确认授权", "用手机扫描二维码，或在浏览器中打开长桥官方授权页。完成后此页会自动更新。"],
      connected: ["已连接", "长桥行情已连接", "返回美股监控即可查看可用的盘前、盘后及夜盘行情。"],
      expired: ["已过期", "长桥授权已过期", "请重新发起授权，获取新的二维码和授权码。"],
    },
    errors: {
      transport: "无法联系扩展服务。请重试。",
      network: "暂时无法连接长桥。请检查网络后再试。",
      provider: "长桥暂时无法处理授权。请稍后再试。",
      denied: "授权未获批准。你可以重新发起授权。",
      expired: "本次授权已过期，请重新发起授权。",
      revoke: "长桥未确认撤销授权。你也可以在长桥账户中检查授权。",
      unsafeUrl: "未收到有效的长桥授权链接。请取消本次授权后重试。",
      qrUnavailable: "无法显示二维码。请使用长桥官方授权链接继续。",
    },
  },
  en: {
    pageTitle: "Connect Longbridge · Stock Monitor",
    navigation: "Stock Monitor",
    back: "Back to U.S. monitoring",
    market: "U.S. extended-hours quotes",
    title: "Connect Longbridge",
    intro: "Connect to see U.S. pre-market, after-hours and overnight quotes. Regular quotes are still available without connecting.",
    qr: "Longbridge authorization QR code",
    codeLabel: "Your authorization code",
    codeHint: "Check that the code matches on Longbridge, or enter it there if asked.",
    openOfficial: "Open Longbridge’s official authorization page",
    expiresIn: "Code expires in:",
    start: "Connect Longbridge",
    retry: "Try again",
    starting: "Starting authorization…",
    checking: "Checking…",
    cancel: "Cancel authorization",
    canceling: "Canceling…",
    disconnect: "Disconnect Longbridge",
    disconnecting: "Disconnecting…",
    quoteHelp: "Longbridge quote permissions ↗",
    privacyTitle: "Market data only",
    privacyBody: "Sign in only on Longbridge’s official page. This extension does not receive your sign-in credentials or place orders.",
    states: {
      checking: ["Checking", "Checking connection status", "Please wait…"],
      unavailable: ["Status unknown", "Could not check connection status", "Please try again."],
      disconnected: ["Not connected", "Authorize market data access", "Starting shows a QR code and an authorization code. It won’t open the Longbridge website automatically."],
      pending: ["Waiting for approval", "Approve access on Longbridge", "Scan the QR code with your phone or open Longbridge’s official authorization page in your browser. This page updates after you approve access."],
      connected: ["Connected", "You’re connected to Longbridge", "Return to U.S. monitoring to see available pre-market, after-hours and overnight quotes."],
      expired: ["Expired", "Longbridge authorization has expired", "Start again to get a new QR code and authorization code."],
    },
    errors: {
      transport: "Could not reach the extension service. Please try again.",
      network: "Could not reach Longbridge. Check your internet connection and try again.",
      provider: "Longbridge could not process the authorization. Please try again later.",
      denied: "Authorization was not approved. You can start again.",
      expired: "This authorization expired. Please start again.",
      revoke: "Longbridge did not confirm that access was revoked. You can also review access in your Longbridge account.",
      unsafeUrl: "No valid Longbridge authorization link was received. Cancel this request and try again.",
      qrUnavailable: "The QR code could not be displayed. Use the official authorization link to continue.",
    },
  },
};

const STATUS = "LONGBRIDGE_STATUS";
const START = "LONGBRIDGE_START";
const POLL = "LONGBRIDGE_POLL";
const CANCEL = "LONGBRIDGE_CANCEL";
const DISCONNECT = "LONGBRIDGE_DISCONNECT";
const connectionStates = new Set(["disconnected", "pending", "connected", "expired"]);

const byId = (id) => document.getElementById(id);
const badge = byId("status");
const heading = byId("state-title");
const description = byId("state-description");
const pending = byId("pending");
const verification = byId("verification");
const qrFrame = byId("qr-frame");
const canvas = byId("qr");
const codeDetails = byId("code-details");
const userCode = byId("user-code");
const officialLink = byId("official-link");
const officialHost = byId("official-host");
const countdown = byId("countdown");
const notice = byId("notice");
const actions = byId("actions");
const start = byId("start");
const cancel = byId("cancel");
const returnLink = byId("return");
const disconnect = byId("disconnect");
const quoteHelp = byId("quote-help");

let labels = copy.zh;
let connection;
let transportFailed = false;
let manualRequest;
let pollRequest;
let pollRetryAt = 0;
let timer;
let verificationSource;
let verificationError;

function text(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function setLanguage(language) {
  const english = language === "en";
  labels = english ? copy.en : copy.zh;
  document.documentElement.lang = english ? "en" : "zh-CN";
  document.title = labels.pageTitle;
  if (english) quoteHelp.querySelector("a").href = "https://open.longbridge.com/docs/quote/overview";
  for (const node of document.querySelectorAll("[data-copy]")) text(node, labels[node.dataset.copy]);
  for (const node of document.querySelectorAll("[data-label]")) node.setAttribute("aria-label", labels[node.dataset.label]);
}

function trustedVerificationUrl(raw) {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
      /(^|\.)longbridge\.(com|cn)$/.test(url.hostname)) return url;
  } catch {
    // The code and link are not displayed for a missing or invalid official URL.
  }
  return null;
}

function drawQr(href) {
  const { data } = encode(href, { border: 4, ecc: "M" });
  canvas.width = canvas.height = data.length;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return false;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let y = 0; y < data.length; y++) {
    for (let x = 0; x < data.length; x++) {
      if (data[y][x]) ctx.fillRect(x, y, 1, 1);
    }
  }
  return true;
}

function showVerification(source) {
  if (verificationSource === source) return;
  verificationSource = source;
  verificationError = undefined;
  const official = trustedVerificationUrl(source);
  if (!official) {
    officialLink.removeAttribute("href");
    text(officialHost, "");
    qrFrame.hidden = true;
    canvas.width = canvas.height = 0;
    return;
  }

  officialLink.href = official.href;
  text(officialHost, official.hostname);
  try {
    qrFrame.hidden = !drawQr(official.href);
  } catch {
    qrFrame.hidden = true;
  }
  if (qrFrame.hidden) verificationError = "qrUnavailable";
}

function viewState() {
  return connection?.status ?? (transportFailed ? "unavailable" : "checking");
}

function renderActions(state) {
  start.hidden = state !== "disconnected" && state !== "expired" && state !== "unavailable";
  cancel.hidden = state !== "pending";
  quoteHelp.hidden = returnLink.hidden = disconnect.hidden = state !== "connected";
  actions.hidden = start.hidden && cancel.hidden && disconnect.hidden;

  const retry = state !== "disconnected" || transportFailed || connection?.error;
  text(start, manualRequest === START ? labels.starting : manualRequest === STATUS ? labels.checking : retry ? labels.retry : labels.start);
  text(cancel, manualRequest === CANCEL ? labels.canceling : labels.cancel);
  text(disconnect, manualRequest === DISCONNECT ? labels.disconnecting : labels.disconnect);
  for (const button of [start, cancel, disconnect]) {
    button.setAttribute("aria-disabled", String(Boolean(manualRequest)));
  }
}

function render() {
  const focused = document.activeElement;
  const state = viewState();
  const [badgeText, title, body] = labels.states[state];
  badge.dataset.status = state;
  text(badge, badgeText);
  text(heading, title);
  text(description, body);

  pending.hidden = state !== "pending";
  showVerification(pending.hidden ? undefined : connection.verificationUrl);
  text(userCode, pending.hidden ? "" : connection.userCode ?? "");
  codeDetails.hidden = !userCode.textContent;

  let error = transportFailed ? "transport" : connection?.error;
  if (error === "expired" && state === "expired") error = undefined;
  if (!error && !pending.hidden) error = officialLink.hasAttribute("href") ? verificationError : "unsafeUrl";
  const message = labels.errors[error] ?? "";
  text(notice, message);
  notice.hidden = !message;

  renderActions(state);
  tick();
  if (focused?.closest("[hidden]")) heading.focus({ preventScroll: true });
}

function tick() {
  clearTimeout(timer);
  if (connection?.status !== "pending") return;

  const now = Date.now();
  const remaining = Math.max(0, connection.expiresAt - now);
  const seconds = Math.ceil(remaining / 1000);
  text(countdown, `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
  if (!remaining && verification.contains(document.activeElement)) heading.focus({ preventScroll: true });
  verification.hidden = !remaining || !officialLink.hasAttribute("href");

  // At expiry, POLL clears the pending session without contacting Longbridge.
  const due = Math.max(Math.min(connection.nextPollAt, connection.expiresAt), pollRetryAt);
  const canPoll = !manualRequest && !pollRequest;
  const nextSecond = remaining ? (remaining - 1) % 1000 + 1 : Infinity;
  const nextPoll = canPoll && now < due ? due - now : Infinity;
  const nextTick = Math.min(nextSecond, nextPoll);
  if (Number.isFinite(nextTick)) timer = setTimeout(tick, nextTick);
  if (canPoll && now >= due) void send(POLL);
}

async function send(type) {
  if (manualRequest || (type === POLL && pollRequest)) return;

  // A user action supersedes any older poll response in this tab.
  const request = {};
  if (type === POLL) {
    pollRequest = request;
  } else {
    manualRequest = type;
    pollRequest = undefined;
    renderActions(viewState());
  }
  const isCurrent = () => type !== POLL || pollRequest === request;
  try {
    const response = await chrome.runtime.sendMessage({ type });
    if (!isCurrent()) return;
    if (!connectionStates.has(response?.status)) throw new Error("Missing connection status");
    connection = response;
    transportFailed = false;
    pollRetryAt = 0;
  } catch {
    if (!isCurrent()) return;
    transportFailed = true;
    pollRetryAt = Date.now() + 5000;
  } finally {
    if (isCurrent()) {
      if (type === POLL) pollRequest = undefined;
      else manualRequest = undefined;
      render();
    }
  }
}

start.addEventListener("click", () => void send(connection ? START : STATUS));
cancel.addEventListener("click", () => void send(CANCEL));
disconnect.addEventListener("click", () => void send(DISCONNECT));
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.longbridgeConnection && !manualRequest && !pollRequest) {
    void send(STATUS);
  }
});

await initI18n();
setLanguage(getLang());
render();
void send(STATUS);
