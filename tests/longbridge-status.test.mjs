import test from "node:test";
import assert from "node:assert/strict";
import { isLongbridgeSnapshotStale } from "../scripts/longbridge-status.js";

const receivedAt = 1_000_000;

test("does not flag Longbridge data stale before its 30-second minimum refresh interval", () => {
  assert.equal(isLongbridgeSnapshotStale({ receivedAt }, 5, receivedAt + 30_000), false);
  assert.equal(isLongbridgeSnapshotStale({ receivedAt }, 5, receivedAt + 74_999), false);
  assert.equal(isLongbridgeSnapshotStale({ receivedAt }, 5, receivedAt + 75_001), true);
});

test("uses a longer configured interval when checking Longbridge freshness", () => {
  assert.equal(isLongbridgeSnapshotStale({ receivedAt }, 60, receivedAt + 149_999), false);
  assert.equal(isLongbridgeSnapshotStale({ receivedAt }, 60, receivedAt + 150_001), true);
});
