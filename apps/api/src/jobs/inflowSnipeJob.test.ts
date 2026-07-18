import { test } from "node:test";
import assert from "node:assert/strict";
import { planSnipe, assessSnipeability, steemTimeToMs } from "./inflowSnipeJob.js";

const T0 = Date.parse("2026-07-18T21:01:03Z");
const BASE = { postCreatedAtMs: T0, auctionSec: 300, bufferSec: 30, lateLimitSec: 480 };

test("planSnipe: fires exactly at auction end + buffer, never inside the auction", () => {
  const p = planSnipe({ ...BASE, nowMs: T0 + 60_000 });   // detected 1 min after post
  assert.equal(p.action, "wait");
  assert.equal(p.fireAtMs, T0 + 330_000);                  // post + 5:30
  assert.ok(p.fireAtMs > T0 + 300_000, "fire time must be after the auction window");
});

test("planSnipe: due once now reaches the fire time", () => {
  assert.equal(planSnipe({ ...BASE, nowMs: T0 + 330_000 }).action, "fire");
  assert.equal(planSnipe({ ...BASE, nowMs: T0 + 400_000 }).action, "fire");
});

test("planSnipe: too late past the late limit (min observed inflow delay)", () => {
  assert.equal(planSnipe({ ...BASE, nowMs: T0 + 480_000 }).action, "too_late");
});

test("assessSnipeability: healthy pattern stays snipeable", () => {
  const r = assessSnipeability({ hitRate: 1.0, minDelayMin: 8.7, minHitRate: 0.8, minDelayFloorMin: 6 });
  assert.deepEqual(r, { snipeable: true, reason: null });
});

test("assessSnipeability: hit rate below threshold downgrades", () => {
  const r = assessSnipeability({ hitRate: 0.75, minDelayMin: 8.7, minHitRate: 0.8, minDelayFloorMin: 6 });
  assert.equal(r.snipeable, false);
  assert.match(r.reason!, /hit_rate/);
});

test("assessSnipeability: inflow vote faster than the floor downgrades (delay ≈ 0 → not snipeable)", () => {
  const r = assessSnipeability({ hitRate: 1.0, minDelayMin: 4.2, minHitRate: 0.8, minDelayFloorMin: 6 });
  assert.equal(r.snipeable, false);
  assert.match(r.reason!, /4.2 min/);
});

test("assessSnipeability: missing stats are never snipeable", () => {
  assert.equal(assessSnipeability({ hitRate: null, minDelayMin: null, minHitRate: 0.8, minDelayFloorMin: 6 }).snipeable, false);
});

test("steemTimeToMs: chain timestamps without Z are parsed as UTC", () => {
  assert.equal(steemTimeToMs("2026-07-18T21:01:03"), Date.parse("2026-07-18T21:01:03Z"));
  assert.equal(steemTimeToMs("2026-07-18T21:01:03Z"), Date.parse("2026-07-18T21:01:03Z"));
});
