import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveEffectiveCopilotCaps,
  COPILOT_MIN_USER_WEIGHT_BPS, COPILOT_MAX_USER_FLOOR_BPS,
} from "./settingsStore.js";

const PLATFORM = { maxWeightBps: 7_500, vpFloorBps: 8_000, taperKneeBps: 9_000 };
const noOverride = { copilotMaxWeightBps: null, copilotVpFloorBps: null };

test("caps: no overrides → platform defaults, resume keeps the 300-bps hysteresis", () => {
  const c = deriveEffectiveCopilotCaps(noOverride, PLATFORM);
  assert.deepEqual(c, {
    maxWeightBps: 7_500, vpFloorBps: 8_000, vpResumeBps: 8_300,
    taperKneeBps: 9_000, custom: false,
  });
});

test("caps: user overrides tighten the frame and mark it custom", () => {
  const c = deriveEffectiveCopilotCaps({ copilotMaxWeightBps: 4_000, copilotVpFloorBps: 8_800 }, PLATFORM);
  assert.equal(c.maxWeightBps, 4_000);
  assert.equal(c.vpFloorBps,   8_800);
  assert.equal(c.vpResumeBps,  9_100);
  assert.equal(c.custom, true);
});

test("caps: overrides can only tighten — wider values are clamped to the platform frame", () => {
  // Weight above the platform cap and floor below the platform floor are both clamped back.
  const c = deriveEffectiveCopilotCaps({ copilotMaxWeightBps: 9_999, copilotVpFloorBps: 5_000 }, PLATFORM);
  assert.equal(c.maxWeightBps, PLATFORM.maxWeightBps);
  assert.equal(c.vpFloorBps,   PLATFORM.vpFloorBps);
});

test("caps: extreme user values stay inside the user-settable bounds", () => {
  const c = deriveEffectiveCopilotCaps({ copilotMaxWeightBps: 1, copilotVpFloorBps: 9_999 }, PLATFORM);
  assert.equal(c.maxWeightBps, COPILOT_MIN_USER_WEIGHT_BPS);
  assert.equal(c.vpFloorBps,   COPILOT_MAX_USER_FLOOR_BPS);
  assert.ok(c.vpResumeBps <= 10_000);
});

test("caps: a high floor pushes the taper knee up so the VP taper never degenerates", () => {
  // Floor 9200 would sit above the global 9000 knee; the knee must stay above the floor.
  const c = deriveEffectiveCopilotCaps({ copilotMaxWeightBps: null, copilotVpFloorBps: 9_200 }, PLATFORM);
  assert.equal(c.taperKneeBps, 9_700);
  assert.ok(c.taperKneeBps > c.vpFloorBps);
});
