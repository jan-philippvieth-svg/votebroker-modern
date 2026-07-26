/**
 * CoPilot KPI — realized curation baseline of autonomous votes
 * ============================================================
 * Phase 0.3 of the curation optimization plan (DevLog 2026-07-26): a fixed,
 * queryable definition of "what does the CoPilot actually earn", so every
 * optimization (yield layer, timing, pool) can be measured before/after.
 *
 * Two KPIs, both realized-only (payout window closed, curation_reward on chain):
 *   spPerDay           — realized curation SP per calendar day of vote casting
 *   spPerFullVoteEquiv — realized SP normalized to a 100%-weight vote, i.e.
 *                        SUM(realized_sp) / SUM(weight_bps/10000). This is the
 *                        allocation-quality metric: it ignores volume and VP
 *                        level and moves only when votes land on better posts.
 *
 * Source of truth: vb_copilot_shadow_runs rows with executed_tx_id (the
 * executor's broadcasts) joined to vb_vote_outcomes (realized curation from the
 * payout sync). Manual votes are excluded by construction.
 */

import { getDb } from "../db/index.js";

export interface CopilotKpiVoteRow {
  votedDay:    string;        // YYYY-MM-DD (UTC) of the broadcast
  weightBps:   number;
  realizedSp:  number | null; // null until the post's payout resolved
}

export interface CopilotKpiDay {
  day:                string;
  votes:              number;
  resolvedVotes:      number;
  weightBpsTotal:     number;
  realizedSp:         number;  // resolved votes only
  spPerFullVoteEquiv: number | null; // null while nothing resolved that day
}

export interface CopilotKpiSummary {
  windowDays:         number;
  votes:              number;
  resolvedVotes:      number;
  resolvedShare:      number;          // 0..1 — how much of the window is measurable yet
  realizedSp:         number;
  spPerDay:           number | null;   // realized SP / days that have ≥1 resolved vote
  spPerFullVoteEquiv: number | null;   // resolved votes only
  days:               CopilotKpiDay[];
}

/** Pure aggregation — testable without a DB. */
export function summarizeCopilotKpi(rows: CopilotKpiVoteRow[], windowDays: number): CopilotKpiSummary {
  const byDay = new Map<string, CopilotKpiDay>();
  for (const row of rows) {
    let day = byDay.get(row.votedDay);
    if (!day) {
      day = { day: row.votedDay, votes: 0, resolvedVotes: 0, weightBpsTotal: 0, realizedSp: 0, spPerFullVoteEquiv: null };
      byDay.set(row.votedDay, day);
    }
    day.votes++;
    day.weightBpsTotal += row.weightBps;
    if (row.realizedSp !== null) {
      day.resolvedVotes++;
      day.realizedSp += row.realizedSp;
    }
  }

  // spPerFullVoteEquiv normalizes over the weight of RESOLVED votes only —
  // pending votes have no realized SP yet and would drag the ratio to zero.
  let totalResolvedWeight = 0;
  for (const row of rows) {
    if (row.realizedSp !== null) totalResolvedWeight += row.weightBps;
  }
  const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  for (const day of days) {
    const resolvedWeight = rows
      .filter(r => r.votedDay === day.day && r.realizedSp !== null)
      .reduce((s, r) => s + r.weightBps, 0);
    day.spPerFullVoteEquiv = resolvedWeight > 0
      ? round4(day.realizedSp * 10_000 / resolvedWeight)
      : null;
    day.realizedSp = round4(day.realizedSp);
  }

  const votes         = rows.length;
  const resolvedVotes = rows.filter(r => r.realizedSp !== null).length;
  const realizedSp    = round4(rows.reduce((s, r) => s + (r.realizedSp ?? 0), 0));
  const resolvedDays  = days.filter(d => d.resolvedVotes > 0).length;

  return {
    windowDays,
    votes,
    resolvedVotes,
    resolvedShare:      votes > 0 ? round4(resolvedVotes / votes) : 0,
    realizedSp,
    spPerDay:           resolvedDays > 0 ? round4(realizedSp / resolvedDays) : null,
    spPerFullVoteEquiv: totalResolvedWeight > 0 ? round4(realizedSp * 10_000 / totalResolvedWeight) : null,
    days,
  };
}

function round4(x: number): number { return Math.round(x * 10_000) / 10_000; }

/** Executed copilot votes of the trailing window, joined with realized curation. */
export function getCopilotKpi(username: string, windowDays = 30): CopilotKpiSummary {
  const rows = getDb().prepare(`
    SELECT date(s.executed_at)     AS votedDay,
           s.executed_weight_bps   AS weightBps,
           o.realized_sp           AS realizedSp
    FROM vb_copilot_shadow_runs s
    LEFT JOIN vb_vote_outcomes o
      ON o.username = s.username AND o.author = s.author AND o.permlink = s.permlink
    WHERE s.username = ?
      AND s.executed_tx_id IS NOT NULL
      AND s.executed_weight_bps IS NOT NULL
      AND s.executed_at >= datetime('now', ?)
    ORDER BY s.executed_at ASC
  `).all(username, `-${Math.max(1, Math.floor(windowDays))} days`) as CopilotKpiVoteRow[];
  return summarizeCopilotKpi(rows, windowDays);
}
