import { test } from "node:test";
import assert from "node:assert/strict";
import { msUntilNextFullRun, msUntilNextIncrementalRun } from "./payoutSync.js";

const MIN = 60_000;
const HOUR = 3_600_000;

// ── full run: daily 04:00 UTC ───────────────────────────────────────────────────

test("msUntilNextFullRun: same-day 04:00 when the hour has not passed", () => {
  assert.equal(msUntilNextFullRun(new Date("2026-07-31T01:00:00Z")), 3 * HOUR);
  assert.equal(msUntilNextFullRun(new Date("2026-07-31T03:59:00Z")), 1 * MIN);
});

test("msUntilNextFullRun: rolls to the next day once 04:00 has passed", () => {
  assert.equal(msUntilNextFullRun(new Date("2026-07-31T04:00:00Z")), 24 * HOUR);
  assert.equal(msUntilNextFullRun(new Date("2026-07-31T18:00:00Z")), 10 * HOUR);
});

// ── incremental run: hourly at :20 ──────────────────────────────────────────────

test("msUntilNextIncrementalRun: same hour when :20 has not passed", () => {
  assert.equal(msUntilNextIncrementalRun(new Date("2026-07-31T18:00:00Z")), 20 * MIN);
  assert.equal(msUntilNextIncrementalRun(new Date("2026-07-31T18:19:00Z")), 1 * MIN);
});

test("msUntilNextIncrementalRun: rolls to the next hour once :20 has passed", () => {
  assert.equal(msUntilNextIncrementalRun(new Date("2026-07-31T18:20:00Z")), 1 * HOUR);
  assert.equal(msUntilNextIncrementalRun(new Date("2026-07-31T18:45:00Z")), 35 * MIN);
});

test("msUntilNextIncrementalRun: crosses the day boundary", () => {
  assert.equal(msUntilNextIncrementalRun(new Date("2026-07-31T23:30:00Z")), 50 * MIN);
});

// The hourly tick must never collide with the 04:00 full run — otherwise the
// shared _running guard would make one of them a no-op every single day.
test("incremental tick never lands on the full-run minute", () => {
  for (let h = 0; h < 24; h++) {
    const now  = new Date(Date.UTC(2026, 6, 31, h, 0, 0));
    const next = new Date(now.getTime() + msUntilNextIncrementalRun(now));
    assert.notEqual(
      `${next.getUTCHours()}:${next.getUTCMinutes()}`,
      `${4}:${0}`,
      `incremental run collides with full run at hour ${h}`,
    );
  }
});
