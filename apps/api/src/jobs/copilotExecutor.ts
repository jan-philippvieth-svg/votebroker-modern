/**
 * CoPilot Executor — Phase B: autonomous vote broadcasts
 * ======================================================
 * Turns fresh `would_vote` decisions from the shadow evaluation into REAL
 * broadcasts for users who explicitly opted into autonomy
 * (user_settings.copilot_autonomy = 1 — dashboard toggle, default off).
 *
 * Every broadcast must pass ALL guardrails (evaluateCopilotGuardrails, pure and
 * unit-tested) plus the shared broadcast policy (posting authority, WIF,
 * account status). The guardrail caps live in copilotConfig:
 *   - maxWeightBps: hard per-vote weight cap (strategy weight is clamped)
 *   - vpFloorBps:   pause voting when a vote would push VP below this floor
 *   - vpResumeBps:  hysteresis — once paused, resume only at/above this VP
 *
 * There is deliberately NO fixed votes-per-day cap: daily volume follows from
 * weight × available VP. The floor/resume pair (default 80 % / 83 %) gives a
 * 3-pp recovery buffer so the executor doesn't flap right at the boundary.
 * The pause state persists across runs in user_settings.copilot_vp_cooldown.
 *
 * Concentration is bounded per AUTHOR instead: a quality-scaled rolling-24h
 * cap (computeAuthorDailyCap, copilotConfig.authorCap) keeps any single
 * prolific author from absorbing the whole vote budget. Pinned rules are
 * exempt — they are explicit user intent, like the weight-clamp exemption.
 *
 * Weights are set by the optimizer (computeOptimizedWeightBps): the strategy
 * weight is only the base, v4 quality raises it toward maxWeightBps, and the
 * VP level scales overall generosity. immer_voten rules are pinned: they skip
 * the score gate upstream and vote exactly at their configured weight here.
 *
 * Audit trail: vote_broadcast_attempt/success/blocked audit events with
 * voteSource "copilot" (they appear in the dashboard's today view like any
 * other vote), executed_at/executed_tx_id/executed_error on the decision row
 * in vb_copilot_shadow_runs, and recordVoteAtBroadcast feeds the outcomes
 * pipeline so realized curation of autonomous votes is measured automatically.
 */

import { getDb } from "../db/index.js";
import { broadcastConfig, copilotConfig } from "../config.js";
import { getUserSettings, getEffectiveCopilotCaps } from "../settings/settingsStore.js";
import { hasConsent } from "../consent/consentStore.js";
import { writeAuditEvent, type VoteRuleType } from "../audit/auditLog.js";
import { vpCostBps } from "../curation/budgetMath.js";
import {
  createSteemClient, getPostingAuthority, broadcastServerSideVote, evaluateVoteBroadcastPolicy,
} from "../chain/steemBroadcaster.js";
import { getCachedAuthority, setCachedAuthority } from "../chain/authorityCache.js";
import { getAccount } from "../mockStore.js";

// Steem allows one vote per account per block (3 s) — keep broadcasts spaced.
const BROADCAST_SPACING_MS = 3_500;

export interface CopilotCandidate {
  rowId:       string;         // vb_copilot_shadow_runs.id
  author:      string;
  permlink:    string;
  weightBps:   number;         // strategy weight (optimizer base)
  category:    string | null;
  pinned:      boolean;        // immer_voten/inflow_snipe: vote exactly as configured — no optimizer, no clamp
  v4PGood:     number | null;  // v4 quality on this candidate (drives relative strength)
  v4Threshold: number | null;
  // Realized-yield multiplier for this author (curation/authorYield.ts, ADR-009):
  // scales the v4-quality headroom only — null/absent = neutral (legacy behavior).
  yieldMultiplier?: number | null;
  ruleType?:   VoteRuleType;   // special rule engine that produced this candidate (tagged in every audit row)
}

/**
 * Weight optimizer (B3 + yield layer): v4 quality sets the relative strength,
 * current VP the overall generosity, and the author's realized-yield multiplier
 * modulates ONLY the quality headroom:
 *
 *   w = g × (b + (maxW − b) × clamp01(q × m))
 *
 * m comes from curation/authorYield.ts (ADR-009): proven-strong authors get
 * their boost accelerated (m > 1, still hard-capped at maxW via clamp01),
 * proven-weak authors keep a bounded fraction of it (m ≥ exploration floor).
 * Missing yield data means m = 1 — bit-identical to the pre-yield behavior.
 * The strategy base b is never reduced: w ≥ g × b holds for every author, so
 * the user's configured band weight is untouched by the yield layer.
 * Missing v4 fields degrade to q = 0 (base weight, VP-scaled).
 */
export function computeOptimizedWeightBps(p: {
  baseWeightBps:    number;
  pGood:            number | null;
  threshold:        number | null;
  vpBps:            number;
  yieldMultiplier?: number | null;
  caps: { maxWeightBps: number; vpFloorBps: number; taperKneeBps: number };
}): number {
  const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
  const b = Math.min(p.baseWeightBps, p.caps.maxWeightBps);
  const q = p.pGood != null && p.threshold != null && p.threshold < 1
    ? clamp01((p.pGood - p.threshold) / (1 - p.threshold))
    : 0;
  const m = p.yieldMultiplier != null && p.yieldMultiplier > 0 ? p.yieldMultiplier : 1;
  const g = p.caps.taperKneeBps > p.caps.vpFloorBps
    ? clamp01((p.vpBps - p.caps.vpFloorBps) / (p.caps.taperKneeBps - p.caps.vpFloorBps))
    : 1;
  return Math.round(g * (b + (p.caps.maxWeightBps - b) * clamp01(q * m)));
}

/**
 * Per-author cap: how many autonomous votes this author may receive per
 * rolling 24 h. Quality-scaled with the SAME q as the weight optimizer —
 * minPerDay right at the v4 threshold, maxPerDay at pGood = 1, so proven
 * authors get headroom while borderline ones stay tightly bounded. Missing
 * v4 fields degrade to q = 0 (the conservative minimum).
 */
export function computeAuthorDailyCap(p: {
  pGood:     number | null;
  threshold: number | null;
  caps: { minPerDay: number; maxPerDay: number };
}): number {
  const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
  const q = p.pGood != null && p.threshold != null && p.threshold < 1
    ? clamp01((p.pGood - p.threshold) / (1 - p.threshold))
    : 0;
  return Math.round(p.caps.minPerDay + (p.caps.maxPerDay - p.caps.minPerDay) * q);
}

export interface GuardrailInput {
  copilotEnabled:     boolean;
  autonomyEnabled:    boolean;
  hasAutoVoteConsent: boolean;
  vpBps:              number;   // VP before this vote
  inVpCooldown:       boolean;  // hysteresis: floor was breached, waiting for recovery
  weightBps:          number;   // requested weight (optimizer output, or pinned rule weight)
  pinned:             boolean;  // immer_voten: exempt from maxWeightBps clamp and author cap (never from the VP floor)
  authorVotes24h:     number;   // autonomous votes already broadcast to this author in the trailing 24 h
  authorDailyCap:     number;   // quality-scaled per-author cap (computeAuthorDailyCap)
  caps: { maxWeightBps: number; vpFloorBps: number; vpResumeBps: number };
}

export type GuardrailResult =
  | { allowed: true;  weightBps: number }      // weight after clamping
  | { allowed: false; reason: string };

/** Pure guardrail evaluation — every autonomous broadcast passes through here. */
export function evaluateCopilotGuardrails(g: GuardrailInput): GuardrailResult {
  if (!g.copilotEnabled)     return { allowed: false, reason: "copilot_disabled" };
  if (!g.autonomyEnabled)    return { allowed: false, reason: "autonomy_disabled" };
  if (!g.hasAutoVoteConsent) return { allowed: false, reason: "missing_auto_vote_consent" };
  // Hysteresis: once the floor was breached, stay paused until VP has
  // recovered to the resume mark — never resume right at the floor.
  if (g.inVpCooldown && g.vpBps < g.caps.vpResumeBps) {
    return { allowed: false, reason: `vp_cooldown (vp=${g.vpBps} resume=${g.caps.vpResumeBps})` };
  }
  // Per-author concentration guard: quality-scaled cap on autonomous votes per
  // author per rolling 24 h. Pinned rules are user intent and exempt.
  if (!g.pinned && g.authorVotes24h >= g.authorDailyCap) {
    return { allowed: false, reason: `author_daily_cap (${g.authorVotes24h}/${g.authorDailyCap})` };
  }
  // Pinned rules carry an explicit user-configured weight — the cap is for
  // optimizer output, not for user intent. The VP floor below applies to both.
  const weightBps = g.pinned
    ? Math.min(g.weightBps, 10_000)
    : Math.min(g.weightBps, g.caps.maxWeightBps);
  if (weightBps < 1) return { allowed: false, reason: "zero_weight" };
  if (g.vpBps - vpCostBps(weightBps) < g.caps.vpFloorBps) {
    return { allowed: false, reason: `vp_floor (vp=${g.vpBps} floor=${g.caps.vpFloorBps})` };
  }
  return { allowed: true, weightBps };
}

// VP-cooldown persistence — job state, deliberately NOT part of the
// user-facing settings API (settingsStore never reads or writes it).
function getVpCooldown(username: string): boolean {
  const row = getDb().prepare(
    "SELECT copilot_vp_cooldown AS c FROM user_settings WHERE username = ?"
  ).get(username) as { c: number | null } | undefined;
  return row?.c === 1;
}

function setVpCooldown(username: string, active: boolean): void {
  getDb().prepare(`
    INSERT INTO user_settings (username, copilot_vp_cooldown, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(username) DO UPDATE SET
      copilot_vp_cooldown = excluded.copilot_vp_cooldown,
      updated_at          = excluded.updated_at
  `).run(username, active ? 1 : 0);
}

function markRow(rowId: string, fields: { txId?: string; error?: string; weightBps?: number }): void {
  getDb().prepare(`
    UPDATE vb_copilot_shadow_runs
    SET executed_at = ?, executed_tx_id = ?, executed_error = ?, executed_weight_bps = ?
    WHERE id = ?
  `).run(new Date().toISOString(), fields.txId ?? null, fields.error ?? null, fields.weightBps ?? null, rowId);
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export interface ExecutionSummary {
  broadcast: number;
  blocked:   number;
  failed:    number;
}

/**
 * Execute fresh would_vote decisions for one user. Candidates come from the
 * shadow run that JUST evaluated them (never stale rows). Settings, consent and
 * caps are re-read here — the executor trusts nothing the caller resolved earlier.
 */
export async function executeCopilotVotes(params: {
  username:         string;
  runId:            string;   // shadow run id — tags every audit event and log line of this executor pass
  vpBps:            number;   // VP at evaluation time
  fullPowerVoteUsd: number;   // SP-derived estimate (implausible-quote check)
  candidates:       CopilotCandidate[];
  log?:             typeof console;
}): Promise<ExecutionSummary> {
  const log = params.log ?? console;
  const summary: ExecutionSummary = { broadcast: 0, blocked: 0, failed: 0 };
  if (params.candidates.length === 0) return summary;

  const settings = getUserSettings(params.username);
  if (!settings.copilotAutonomy) return summary;   // silent: autonomy is off for this user

  // Caps: per-user frame where the user set one, platform defaults otherwise (B5).
  const caps = getEffectiveCopilotCaps(params.username);

  // Posting authority — cached per process, resolved once per run.
  const client  = createSteemClient();
  const cached  = getCachedAuthority(params.username);
  let hasAuthority: boolean;
  try {
    hasAuthority = cached !== null ? cached : await getPostingAuthority({ client, username: params.username });
    if (cached === null) setCachedAuthority(params.username, hasAuthority);
  } catch (err) {
    log.warn(`[CoPilotExec] ${params.username}: authority check failed — no broadcasts this run`, err);
    return summary;
  }

  let vpBps      = params.vpBps;
  let inCooldown = getVpCooldown(params.username);

  // Per-author concentration guard: this executor's own broadcasts in the
  // trailing 24 h (manual votes don't count — the cap bounds autonomous
  // concentration, not user intent). Incremented in-memory as the run votes.
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const authorVotes24h = new Map<string, number>(
    (getDb().prepare(`
      SELECT author, COUNT(*) AS n FROM vb_copilot_shadow_runs
      WHERE username = ? AND executed_tx_id IS NOT NULL AND executed_at >= ? AND author IS NOT NULL
      GROUP BY author
    `).all(params.username, since) as { author: string; n: number }[])
      .map(r => [r.author, r.n])
  );

  // Recovery: the pause lifts only once VP is back at the resume mark.
  if (inCooldown && vpBps >= caps.vpResumeBps) {
    setVpCooldown(params.username, false);
    inCooldown = false;
    log.info(`[CoPilotExec] ${params.username}: VP recovered to ${vpBps} bps (≥ ${caps.vpResumeBps}) — cooldown lifted`);
  }

  // Short form matches the shadow job's own log lines ("run 92136171 — …"),
  // so one grep correlates evaluation and execution of the same pass.
  const runTag = `run=${params.runId.slice(0, 8)}`;

  for (const cand of params.candidates) {
    // Weight optimizer — recomputed per vote against the CURRENT (declining)
    // VP so a long run tapers itself. Pinned rules vote exactly as configured.
    const requestedWeightBps = cand.pinned ? cand.weightBps : computeOptimizedWeightBps({
      baseWeightBps:   cand.weightBps,
      pGood:           cand.v4PGood,
      threshold:       cand.v4Threshold,
      vpBps,
      yieldMultiplier: cand.yieldMultiplier,
      caps: {
        maxWeightBps: caps.maxWeightBps,
        vpFloorBps:   caps.vpFloorBps,
        taperKneeBps: caps.taperKneeBps,
      },
    });

    const gate = evaluateCopilotGuardrails({
      copilotEnabled:     settings.copilotEnabled,
      autonomyEnabled:    settings.copilotAutonomy,
      hasAutoVoteConsent: hasConsent(params.username, "auto_vote"),
      vpBps,
      inVpCooldown:       inCooldown,
      weightBps:          requestedWeightBps,
      pinned:             cand.pinned,
      authorVotes24h:     authorVotes24h.get(cand.author) ?? 0,
      authorDailyCap:     computeAuthorDailyCap({
        pGood: cand.v4PGood, threshold: cand.v4Threshold, caps: copilotConfig.authorCap,
      }),
      caps: {
        maxWeightBps: caps.maxWeightBps,
        vpFloorBps:   caps.vpFloorBps,
        vpResumeBps:  caps.vpResumeBps,
      },
    });

    if (!gate.allowed) {
      summary.blocked++;
      markRow(cand.rowId, { error: `guardrail: ${gate.reason}` });
      writeAuditEvent({
        type: "vote_broadcast_blocked", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: requestedWeightBps,
        voteSource: "copilot", ruleType: cand.ruleType, detail: `copilot guardrail: ${gate.reason} | ${runTag}`,
      });
      // Floor breached → enter cooldown; every further vote this run is
      // blocked too (vp_cooldown) until VP recovers to the resume mark.
      if (!inCooldown && gate.reason.startsWith("vp_floor")) {
        setVpCooldown(params.username, true);
        inCooldown = true;
        log.info(`[CoPilotExec] ${params.username}: VP floor reached (vp=${vpBps} bps) — pausing until ≥ ${caps.vpResumeBps} bps`);
      }
      continue;
    }

    const policy = evaluateVoteBroadcastPolicy({
      hasConsent:          true,   // guardrails checked the auto_vote consent above
      hasPostingAuthority: hasAuthority,
      hasPostingWif:       Boolean(broadcastConfig.postingWif),
      accountStatus:       getAccount(params.username).status,
      fullPowerVoteUsd:    params.fullPowerVoteUsd,
      weightBps:           gate.weightBps,
    });
    if (!policy.allowed) {
      summary.blocked++;
      markRow(cand.rowId, { error: `policy: ${policy.reason}` });
      writeAuditEvent({
        type: "vote_broadcast_blocked", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
        voteSource: "copilot", ruleType: cand.ruleType, detail: `copilot policy: ${policy.reason} | ${runTag}`,
      });
      // Authority/WIF problems are systemic — every further candidate hits them too.
      if (policy.reason === "missing_posting_authority" || policy.reason === "missing_posting_wif") break;
      continue;
    }

    writeAuditEvent({
      type: "vote_broadcast_attempt", username: params.username,
      author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
      voteSource: "copilot", ruleType: cand.ruleType,
      detail: `copilot autonomous broadcast | ${runTag} vp=${vpBps} base=${cand.weightBps}`
        + (cand.pinned ? " pinned" : ` pGood=${cand.v4PGood?.toFixed(3) ?? "n/a"} yieldM=${cand.yieldMultiplier?.toFixed(2) ?? "n/a"}`),
    });

    try {
      const result = await broadcastServerSideVote({
        client, voter: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
      });
      summary.broadcast++;
      vpBps -= vpCostBps(gate.weightBps);
      authorVotes24h.set(cand.author, (authorVotes24h.get(cand.author) ?? 0) + 1);
      markRow(cand.rowId, { txId: result.transactionId, weightBps: gate.weightBps });
      writeAuditEvent({
        type: "vote_broadcast_success", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
        transactionId: result.transactionId, voteSource: "copilot", ruleType: cand.ruleType,
        detail: `copilot broadcast accepted | ${runTag} txId=${result.transactionId}`,
      });
      // Outcomes pipeline (fire and forget, mirrors routes.ts)
      import("../chain/globalVoteOutcomes.js").then(({ recordVoteAtBroadcast }) =>
        recordVoteAtBroadcast({
          voter:            params.username,
          author:           cand.author,
          permlink:         cand.permlink,
          weightBps:        gate.weightBps,
          transactionId:    result.transactionId,
          vpBeforeBps:      vpBps + vpCostBps(gate.weightBps),
          strategyCategory: cand.category,
        }).catch(() => {})
      ).catch(() => {});
      log.info(`[CoPilotExec] ${params.username} ${runTag}: voted @${cand.author}/${cand.permlink} weight=${gate.weightBps} (base=${cand.weightBps}${cand.pinned ? ", pinned" : ""}) tx=${result.transactionId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.failed++;
      markRow(cand.rowId, { error: `chain: ${msg.slice(0, 300)}` });
      writeAuditEvent({
        type: "vote_broadcast_blocked", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
        voteSource: "copilot", ruleType: cand.ruleType, detail: `copilot chain rejection: ${msg.slice(0, 300)} | ${runTag}`,
      });
      log.warn(`[CoPilotExec] ${params.username}: chain rejected @${cand.author}/${cand.permlink} — ${msg}`);
    }

    await sleep(BROADCAST_SPACING_MS);
  }

  if (summary.broadcast + summary.blocked + summary.failed > 0) {
    log.info(
      `[CoPilotExec] ${params.username} ${runTag}: ${summary.broadcast} broadcast, ` +
      `${summary.blocked} blocked, ${summary.failed} failed`
    );
  }
  return summary;
}
