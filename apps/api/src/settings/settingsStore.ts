import { getDb } from "../db/index.js";
import { DEFAULT_TIMEZONE } from "../utils/timezone.js";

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
    "SELECT timezone, curation_model, copilot_enabled, copilot_autonomy FROM user_settings WHERE username = ?"
  ).get(username) as {
    timezone: string; curation_model: string | null;
    copilot_enabled: number | null; copilot_autonomy: number | null;
  } | undefined;
  return {
    timezone:      row?.timezone ?? DEFAULT_TIMEZONE,
    // New users (no row) and rows predating the column default to weight.
    curationModel: isValidCurationModel(row?.curation_model) ? row!.curation_model as CurationModel : DEFAULT_CURATION_MODEL,
    // NULL (pre-column rows / new users) = enabled; only an explicit 0 disables.
    copilotEnabled: row?.copilot_enabled !== 0,
    // Autonomy is the inverse default: only an explicit 1 enables real votes.
    copilotAutonomy: row?.copilot_autonomy === 1,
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
  };
  db.prepare(`
    INSERT INTO user_settings (username, timezone, curation_model, copilot_enabled, copilot_autonomy, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(username) DO UPDATE SET
      timezone         = excluded.timezone,
      curation_model   = excluded.curation_model,
      copilot_enabled  = excluded.copilot_enabled,
      copilot_autonomy = excluded.copilot_autonomy,
      updated_at       = excluded.updated_at
  `).run(username, next.timezone, next.curationModel, next.copilotEnabled ? 1 : 0, next.copilotAutonomy ? 1 : 0);
  return next;
}
