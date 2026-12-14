const MARKET_TIMEZONE = {
  a: "Asia/Shanghai",
  hk: "Asia/Hong_Kong",
  us: "America/New_York"
};

// 连续竞价时段（本地时间，单位：分钟）
const REGULAR_SESSIONS = {
  a: [
    [9 * 60 + 30, 11 * 60 + 30],
    [13 * 60, 15 * 60]
  ],
  hk: [
    [9 * 60 + 30, 12 * 60],
    [13 * 60, 16 * 60]
  ],
  us: [[9 * 60 + 30, 16 * 60]]
};

// 美股盘前/盘后（这些时段免费接口通常拿不到成交价）
const EXTENDED_SESSIONS = {
  us: {
    pre: [4 * 60, 9 * 60 + 30],
    post: [16 * 60, 20 * 60]
  }
};

const WEEKEND_KEYS = new Set(["Sat", "Sun"]);

function zonedClock(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);

  const pick = (type) => parts.find((part) => part.type === type)?.value;
  const hour = Number(pick("hour")) % 24;
  const minute = Number(pick("minute"));

  return {
    weekday: pick("weekday"),
    minutes: hour * 60 + minute
  };
}

export function getMarketSession(market, date = new Date()) {
  const timeZone = MARKET_TIMEZONE[market];
  if (!timeZone) {
    return null;
  }

  const { weekday, minutes } = zonedClock(date, timeZone);

  if (WEEKEND_KEYS.has(weekday)) {
    return { state: "closed", label: "休市", timeZone };
  }

  const regular = (REGULAR_SESSIONS[market] || []).some(
    ([start, end]) => minutes >= start && minutes < end
  );
  if (regular) {
    return { state: "regular", label: "盘中", timeZone };
  }

  const extended = EXTENDED_SESSIONS[market];
  if (extended) {
    if (minutes >= extended.pre[0] && minutes < extended.pre[1]) {
      return { state: "pre", label: "盘前", timeZone };
    }
    if (minutes >= extended.post[0] && minutes < extended.post[1]) {
      return { state: "post", label: "盘后", timeZone };
    }
  }

  return { state: "closed", label: "休市", timeZone };
}

export function isTradingHours(session) {
  return Boolean(session) && session.state !== "closed";
}

export function formatAge(fromIso, now = Date.now()) {
  const timestamp = fromIso ? Date.parse(fromIso) : NaN;
  if (!Number.isFinite(timestamp)) {
    return "";
  }

  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) {
    return `${seconds} 秒前`;
  }

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} 小时前`;
  }

  return `${Math.round(hours / 24)} 天前`;
}