import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeCopilotKpi, type CopilotKpiVoteRow } from "./copilotKpi.js";

function row(votedDay: string, weightBps: number, realizedSp: number | null): CopilotKpiVoteRow {
  return { votedDay, weightBps, realizedSp };
}

test("kpi: empty window yields zeros and null rates", () => {
  const s = summarizeCopilotKpi([], 30);
  assert.equal(s.votes, 0);
  assert.equal(s.resolvedVotes, 0);
  assert.equal(s.realizedSp, 0);
  assert.equal(s.spPerDay, null);
  assert.equal(s.spPerFullVoteEquiv, null);
  assert.deepEqual(s.days, []);
});

test("kpi: spPerFullVoteEquiv normalizes over resolved weight only", () => {
  const s = summarizeCopilotKpi([
    row("2026-07-18", 5_000, 0.25),   // resolved: 0.5 SP per full vote
    row("2026-07-18", 5_000, null),   // pending — must NOT dilute the ratio
  ], 30);
  assert.equal(s.votes, 2);
  assert.equal(s.resolvedVotes, 1);
  assert.equal(s.spPerFullVoteEquiv, 0.5);
  assert.equal(s.days[0].spPerFullVoteEquiv, 0.5);
});

test("kpi: spPerDay averages over days that have resolved votes", () => {
  const s = summarizeCopilotKpi([
    row("2026-07-18", 10_000, 0.2),
    row("2026-07-19", 10_000, 0.4),
    row("2026-07-20", 10_000, null),  // fully pending day — excluded from spPerDay
  ], 30);
  assert.equal(s.realizedSp, 0.6);
  assert.equal(s.spPerDay, 0.3);
  assert.equal(s.days.length, 3);
  assert.equal(s.days[2].spPerFullVoteEquiv, null);
});

test("kpi: resolvedShare reflects measurable fraction of the window", () => {
  const s = summarizeCopilotKpi([
    row("2026-07-18", 1_000, 0.01),
    row("2026-07-19", 1_000, null),
    row("2026-07-20", 1_000, null),
    row("2026-07-21", 1_000, null),
  ], 30);
  assert.equal(s.resolvedShare, 0.25);
});

test("kpi: days come back sorted ascending", () => {
  const s = summarizeCopilotKpi([
    row("2026-07-20", 1_000, 0.01),
    row("2026-07-18", 1_000, 0.02),
    row("2026-07-19", 1_000, 0.03),
  ], 30);
  assert.deepEqual(s.days.map(d => d.day), ["2026-07-18", "2026-07-19", "2026-07-20"]);
});
