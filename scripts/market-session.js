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

const WEEKEND_KEYS = new Set(["Sat", "Sun"]);
const CLOCKS = Object.fromEntries(Object.values(MARKET_TIMEZONE).map((timeZone) => [
  timeZone,
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  })
]));

function zonedClock(date, timeZone) {
  const parts = CLOCKS[timeZone].formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type).value;
  return {
    weekday: pick("weekday"),
    minutes: Number(pick("hour")) * 60 + Number(pick("minute")),
    day: `${pick("year")}-${pick("month")}-${pick("day")}`
  };
}

export function getMarketSession(market, date = new Date()) {
  const timeZone = MARKET_TIMEZONE[market];
  if (!timeZone) {
    return null;
  }

  const { weekday, minutes, day } = zonedClock(date, timeZone);

  // 夜盘从周日到周四 20:00 开始，跨午夜后仍属于同一时段。
  if (market === "us") {
    if (minutes < 4 * 60 && !WEEKEND_KEYS.has(weekday)) {
      const previousDay = zonedClock(date.getTime() - 4 * 60 * 60 * 1000, timeZone).day;
      return { state: "overnight", label: "夜盘", timeZone, key: `${previousDay}:overnight` };
    }
    if (minutes >= 20 * 60 && weekday !== "Fri" && weekday !== "Sat") {
      return { state: "overnight", label: "夜盘", timeZone, key: `${day}:overnight` };
    }
  }

  if (WEEKEND_KEYS.has(weekday)) {
    return { state: "closed", label: "休市", timeZone };
  }

  const regular = (REGULAR_SESSIONS[market] || []).some(
    ([start, end]) => minutes >= start && minutes < end
  );
  if (regular) {
    return {
      state: "regular",
      label: "盘中",
      timeZone,
      ...(market === "us" ? { key: `${day}:regular` } : {})
    };
  }

  if (market === "us") {
    if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) {
      return { state: "pre", label: "盘前", timeZone, key: `${day}:pre` };
    }
    if (minutes >= 16 * 60 && minutes < 20 * 60) {
      return { state: "post", label: "盘后", timeZone, key: `${day}:post` };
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