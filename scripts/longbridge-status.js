import { LONG_BRIDGE_MIN_REFRESH_INTERVAL_SECONDS } from "./config.js";

export function isLongbridgeSnapshotStale(snapshot, refreshIntervalSeconds, now = Date.now()) {
  if (!snapshot?.receivedAt) return false;
  const intervalSeconds = Math.max(
    LONG_BRIDGE_MIN_REFRESH_INTERVAL_SECONDS,
    Number(refreshIntervalSeconds) || 0
  );
  return now - snapshot.receivedAt > Math.max(15000, intervalSeconds * 2500);
}
