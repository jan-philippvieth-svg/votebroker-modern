import { getDb } from "../db/index.js";
import { DEFAULT_TIMEZONE } from "../utils/timezone.js";
import { copilotConfig } from "../config.js";

// Curation reward estimation model.
//   "weight"  — share = my_weight / sum_weight. Matches how the chain distributes
//               curation rewards; validated as the lower-error model (DevLog 2026-06-20).
//   "rshares" — share = my_rshares / sum_rshares. Legacy/research option, kept for
//               side-by-side comparison until more outcomes accumulate.
export type CurationModel = "weight" | "rshares";
export const DEFAULT_CURATION_MODEL: CurationModel = "weight";

export interface UserSettings {
  timezone:       string;
  curationModel:  CurationModel;
  // Per-user CoPilot master switch. Gates the shadow evaluation today and is the
  // hard kill switch for the Phase-B executor. Default true (NULL in DB).
  copilotEnabled: boolean;
  // CoPilot autonomy: REAL broadcasts with the user's VP. Default FALSE — only
  // an explicit opt-in (dashboard toggle) may ever enable this.
  copilotAutonomy: boolean;
  // Per-user caps (B5) — the frame the user sets for the CoPilot. null = platform
  // default from copilotConfig. Users can only tighten, never widen: max weight
  // is clamped to the global cap, the VP floor never goes below the global floor.
  copilotMaxWeightBps: number | null;
  copilotVpFloorBps:   number | null;
}

// User-settable ranges for the per-user caps. The lower weight bound keeps a
// vote meaningful (1 % = 100 bps); the upper floor bound leaves the executor
// room below the resume mark (floor + 300 must stay ≤ 10 000).
export const COPILOT_MIN_USER_WEIGHT_BPS = 100;
export const COPILOT_MAX_USER_FLOOR_BPS  = 9_500;

export function isValidCopilotMaxWeightBps(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v)
    && v >= COPILOT_MIN_USER_WEIGHT_BPS && v <= copilotConfig.maxWeightBps;
}

export function isValidCopilotVpFloorBps(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v)
    && v >= copilotConfig.vpFloorBps && v <= COPILOT_MAX_USER_FLOOR_BPS;
}

export interface EffectiveCopilotCaps {
  maxWeightBps: number;
  vpFloorBps:   number;
  vpResumeBps:  number;   // floor + 300 bps hysteresis buffer, like the global pair
  taperKneeBps: number;   // global knee, pushed up if a custom floor would swallow it
  custom:       boolean;  // true if any per-user override is active
}

/**
 * Pure derivation of the caps the executor/optimizer must use: per-user
 * overrides where set (already validated on write, defensively clamped here),
 * platform defaults otherwise. Derived values keep the global invariants:
 * resume = floor + 300 (hysteresis), knee > floor (so the VP taper never
 * degenerates to "full weight at the floor").
 */
export function deriveEffectiveCopilotCaps(
  user:     { copilotMaxWeightBps: number | null; copilotVpFloorBps: number | null },
  platform: { maxWeightBps: number; vpFloorBps: number; taperKneeBps: number },
): EffectiveCopilotCaps {
  const maxWeightBps = user.copilotMaxWeightBps !== null
    ? Math.min(Math.max(user.copilotMaxWeightBps, COPILOT_MIN_USER_WEIGHT_BPS), platform.maxWeightBps)
    : platform.maxWeightBps;
  const vpFloorBps = user.copilotVpFloorBps !== null
    ? Math.min(Math.max(user.copilotVpFloorBps, platform.vpFloorBps), COPILOT_MAX_USER_FLOOR_BPS)
    : platform.vpFloorBps;
  return {
    maxWeightBps,
    vpFloorBps,
    vpResumeBps:  Math.min(vpFloorBps + 300, 10_000),
    taperKneeBps: Math.max(platform.taperKneeBps, vpFloorBps + 500),
    custom:       user.copilotMaxWeightBps !== null || user.copilotVpFloorBps !== null,
  };
}

export function getEffectiveCopilotCaps(username: string): EffectiveCopilotCaps {
  return deriveEffectiveCopilotCaps(getUserSettings(username), copilotConfig);
}

/** Validates that a value is a supported curation model. */
export function isValidCurationModel(m: unknown): m is CurationModel {
  return m === "weight" || m === "rshares";
}

/** Validates that a string is a supported IANA timezone. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function getUserSettings(username: string): UserSettings {
  const db = getDb();
  const row = db.prepare(
    "SELECT timezone, curation_model, copilot_enabled, copilot_autonomy, copilot_max_weight_bps, copilot_vp_floor_bps FROM user_settings WHERE username = ?"
  ).get(username) as {
    timezone: string; curation_model: string | null;
    copilot_enabled: number | null; copilot_autonomy: number | null;
    copilot_max_weight_bps: number | null; copilot_vp_floor_bps: number | null;
  } | undefined;
  return {
    timezone:      row?.timezone ?? DEFAULT_TIMEZONE,
    // New users (no row) and rows predating the column default to weight.
    curationModel: isValidCurationModel(row?.curation_model) ? row!.curation_model as CurationModel : DEFAULT_CURATION_MODEL,
    // NULL (pre-column rows / new users) = enabled; only an explicit 0 disables.
    copilotEnabled: row?.copilot_enabled !== 0,
    // Autonomy is the inverse default: only an explicit 1 enables real votes.
    copilotAutonomy: row?.copilot_autonomy === 1,
    copilotMaxWeightBps: row?.copilot_max_weight_bps ?? null,
    copilotVpFloorBps:   row?.copilot_vp_floor_bps ?? null,
  };
}

export function getUserTimezone(username: string): string {
  return getUserSettings(username).timezone;
}

export function getUserCurationModel(username: string): CurationModel {
  return getUserSettings(username).curationModel;
}

export function saveUserSettings(username: string, settings: Partial<UserSettings>): UserSettings {
  const db = getDb();
  const current = getUserSettings(username);
  const next: UserSettings = {
    timezone:        settings.timezone        ?? current.timezone,
    curationModel:   settings.curationModel   ?? current.curationModel,
    copilotEnabled:  settings.copilotEnabled  ?? current.copilotEnabled,
    copilotAutonomy: settings.copilotAutonomy ?? current.copilotAutonomy,
    // Caps are nullable: an explicit null resets to the platform default, an
    // absent field keeps the current value (?? would conflate the two).
    copilotMaxWeightBps: settings.copilotMaxWeightBps !== undefined ? settings.copilotMaxWeightBps : current.copilotMaxWeightBps,
    copilotVpFloorBps:   settings.copilotVpFloorBps   !== undefined ? settings.copilotVpFloorBps   : current.copilotVpFloorBps,
  };
  db.prepare(`
    INSERT INTO user_settings (username, timezone, curation_model, copilot_enabled, copilot_autonomy, copilot_max_weight_bps, copilot_vp_floor_bps, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(username) DO UPDATE SET
      timezone               = excluded.timezone,
      curation_model         = excluded.curation_model,
      copilot_enabled        = excluded.copilot_enabled,
      copilot_autonomy       = excluded.copilot_autonomy,
      copilot_max_weight_bps = excluded.copilot_max_weight_bps,
      copilot_vp_floor_bps   = excluded.copilot_vp_floor_bps,
      updated_at             = excluded.updated_at
  `).run(username, next.timezone, next.curationModel, next.copilotEnabled ? 1 : 0, next.copilotAutonomy ? 1 : 0,
         next.copilotMaxWeightBps, next.copilotVpFloorBps);
  return next;
}
