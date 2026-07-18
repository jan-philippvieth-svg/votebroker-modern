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
 * Audit trail: vote_broadcast_attempt/success/blocked audit events with
 * voteSource "copilot" (they appear in the dashboard's today view like any
 * other vote), executed_at/executed_tx_id/executed_error on the decision row
 * in vb_copilot_shadow_runs, and recordVoteAtBroadcast feeds the outcomes
 * pipeline so realized curation of autonomous votes is measured automatically.
 */

import { getDb } from "../db/index.js";
import { copilotConfig, broadcastConfig } from "../config.js";
import { getUserSettings } from "../settings/settingsStore.js";
import { hasConsent } from "../consent/consentStore.js";
import { writeAuditEvent } from "../audit/auditLog.js";
import { vpCostBps } from "../curation/budgetMath.js";
import {
  createSteemClient, getPostingAuthority, broadcastServerSideVote, evaluateVoteBroadcastPolicy,
} from "../chain/steemBroadcaster.js";
import { getCachedAuthority, setCachedAuthority } from "../chain/authorityCache.js";
import { getAccount } from "../mockStore.js";

// Steem allows one vote per account per block (3 s) — keep broadcasts spaced.
const BROADCAST_SPACING_MS = 3_500;

export interface CopilotCandidate {
  rowId:     string;         // vb_copilot_shadow_runs.id
  author:    string;
  permlink:  string;
  weightBps: number;         // strategy weight (pre-cap)
  category:  string | null;
}

export interface GuardrailInput {
  copilotEnabled:     boolean;
  autonomyEnabled:    boolean;
  hasAutoVoteConsent: boolean;
  vpBps:              number;   // VP before this vote
  inVpCooldown:       boolean;  // hysteresis: floor was breached, waiting for recovery
  weightBps:          number;   // requested weight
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
  const weightBps = Math.min(g.weightBps, g.caps.maxWeightBps);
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

function markRow(rowId: string, fields: { txId?: string; error?: string }): void {
  getDb().prepare(`
    UPDATE vb_copilot_shadow_runs
    SET executed_at = ?, executed_tx_id = ?, executed_error = ?
    WHERE id = ?
  `).run(new Date().toISOString(), fields.txId ?? null, fields.error ?? null, rowId);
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

  // Recovery: the pause lifts only once VP is back at the resume mark.
  if (inCooldown && vpBps >= copilotConfig.vpResumeBps) {
    setVpCooldown(params.username, false);
    inCooldown = false;
    log.info(`[CoPilotExec] ${params.username}: VP recovered to ${vpBps} bps (≥ ${copilotConfig.vpResumeBps}) — cooldown lifted`);
  }

  for (const cand of params.candidates) {
    const gate = evaluateCopilotGuardrails({
      copilotEnabled:     settings.copilotEnabled,
      autonomyEnabled:    settings.copilotAutonomy,
      hasAutoVoteConsent: hasConsent(params.username, "auto_vote"),
      vpBps,
      inVpCooldown:       inCooldown,
      weightBps:          cand.weightBps,
      caps: {
        maxWeightBps: copilotConfig.maxWeightBps,
        vpFloorBps:   copilotConfig.vpFloorBps,
        vpResumeBps:  copilotConfig.vpResumeBps,
      },
    });

    if (!gate.allowed) {
      summary.blocked++;
      markRow(cand.rowId, { error: `guardrail: ${gate.reason}` });
      writeAuditEvent({
        type: "vote_broadcast_blocked", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: cand.weightBps,
        voteSource: "copilot", detail: `copilot guardrail: ${gate.reason}`,
      });
      // Floor breached → enter cooldown; every further vote this run is
      // blocked too (vp_cooldown) until VP recovers to the resume mark.
      if (!inCooldown && gate.reason.startsWith("vp_floor")) {
        setVpCooldown(params.username, true);
        inCooldown = true;
        log.info(`[CoPilotExec] ${params.username}: VP floor reached (vp=${vpBps} bps) — pausing until ≥ ${copilotConfig.vpResumeBps} bps`);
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
        voteSource: "copilot", detail: `copilot policy: ${policy.reason}`,
      });
      // Authority/WIF problems are systemic — every further candidate hits them too.
      if (policy.reason === "missing_posting_authority" || policy.reason === "missing_posting_wif") break;
      continue;
    }

    writeAuditEvent({
      type: "vote_broadcast_attempt", username: params.username,
      author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
      voteSource: "copilot",
      detail: `copilot autonomous broadcast | vp=${vpBps}`,
    });

    try {
      const result = await broadcastServerSideVote({
        client, voter: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
      });
      summary.broadcast++;
      vpBps -= vpCostBps(gate.weightBps);
      markRow(cand.rowId, { txId: result.transactionId });
      writeAuditEvent({
        type: "vote_broadcast_success", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
        transactionId: result.transactionId, voteSource: "copilot",
        detail: `copilot broadcast accepted | txId=${result.transactionId}`,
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
      log.info(`[CoPilotExec] ${params.username}: voted @${cand.author}/${cand.permlink} weight=${gate.weightBps} tx=${result.transactionId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.failed++;
      markRow(cand.rowId, { error: `chain: ${msg.slice(0, 300)}` });
      writeAuditEvent({
        type: "vote_broadcast_blocked", username: params.username,
        author: cand.author, permlink: cand.permlink, weightBps: gate.weightBps,
        voteSource: "copilot", detail: `copilot chain rejection: ${msg.slice(0, 300)}`,
      });
      log.warn(`[CoPilotExec] ${params.username}: chain rejected @${cand.author}/${cand.permlink} — ${msg}`);
    }

    await sleep(BROADCAST_SPACING_MS);
  }

  if (summary.broadcast + summary.blocked + summary.failed > 0) {
    log.info(
      `[CoPilotExec] ${params.username}: ${summary.broadcast} broadcast, ` +
      `${summary.blocked} blocked, ${summary.failed} failed`
    );
  }
  return summary;
}
