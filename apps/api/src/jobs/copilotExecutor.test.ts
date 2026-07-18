import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateCopilotGuardrails, type GuardrailInput } from "./copilotExecutor.js";

const CAPS = { maxWeightBps: 5_000, vpFloorBps: 8_000, vpResumeBps: 8_300 };

function input(overrides: Partial<GuardrailInput> = {}): GuardrailInput {
  return {
    copilotEnabled:     true,
    autonomyEnabled:    true,
    hasAutoVoteConsent: true,
    vpBps:              9_500,
    inVpCooldown:       false,
    weightBps:          2_500,
    caps:               CAPS,
    ...overrides,
  };
}

test("guardrails: happy path passes with strategy weight untouched", () => {
  const r = evaluateCopilotGuardrails(input());
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: master switch off blocks before anything else", () => {
  const r = evaluateCopilotGuardrails(input({ copilotEnabled: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /copilot_disabled/);
});

test("guardrails: autonomy off blocks (observation-only users never broadcast)", () => {
  const r = evaluateCopilotGuardrails(input({ autonomyEnabled: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /autonomy_disabled/);
});

test("guardrails: missing auto_vote consent blocks even with autonomy on", () => {
  const r = evaluateCopilotGuardrails(input({ hasAutoVoteConsent: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /missing_auto_vote_consent/);
});

test("guardrails: weight above cap is clamped, not rejected", () => {
  const r = evaluateCopilotGuardrails(input({ weightBps: 10_000 }));
  assert.deepEqual(r, { allowed: true, weightBps: 5_000 });
});

test("guardrails: VP floor — vote that would dip below the floor is blocked", () => {
  // 2500 bps weight costs 50 bps VP: 8040 - 50 = 7990 < 8000 → blocked
  const blocked = evaluateCopilotGuardrails(input({ vpBps: 8_040 }));
  assert.equal(blocked.allowed, false);
  assert.match((blocked as { reason: string }).reason, /vp_floor/);
  // 8060 - 50 = 8010 ≥ 8000 → allowed
  const ok = evaluateCopilotGuardrails(input({ vpBps: 8_060 }));
  assert.equal(ok.allowed, true);
});

test("guardrails: VP floor uses the CLAMPED weight cost", () => {
  // Requested 10000 bps (200 bps VP cost) would breach the floor, but clamped
  // 5000 bps costs 100 bps: 8110 - 100 = 8010 ≥ 8000 → allowed at clamped weight.
  const r = evaluateCopilotGuardrails(input({ vpBps: 8_110, weightBps: 10_000 }));
  assert.deepEqual(r, { allowed: true, weightBps: 5_000 });
});

test("guardrails: cooldown blocks below the resume mark (hysteresis band)", () => {
  // 8200 bps is comfortably above the 8000 floor, but the executor is in
  // cooldown and 8200 < 8300 → still paused. No flapping at the boundary.
  const r = evaluateCopilotGuardrails(input({ inVpCooldown: true, vpBps: 8_200 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /vp_cooldown/);
});

test("guardrails: cooldown lifts at the resume mark", () => {
  const r = evaluateCopilotGuardrails(input({ inVpCooldown: true, vpBps: 8_300 }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: without cooldown the band between floor and resume is votable", () => {
  // Fresh state (e.g. VP spent manually, floor never breached by the copilot):
  // 8100 - 50 = 8050 ≥ 8000 → allowed even though 8100 < resume mark.
  const r = evaluateCopilotGuardrails(input({ vpBps: 8_100 }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: zero weight is rejected", () => {
  const r = evaluateCopilotGuardrails(input({ weightBps: 0 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /zero_weight/);
});
