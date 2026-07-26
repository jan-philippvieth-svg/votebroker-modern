import type { FeePolicy } from "@votebroker/domain";

export { DEFAULT_TIMEZONE } from "./utils/timezone.js";

export const feePolicy: FeePolicy = {
  feeBps: Number(process.env.VOTEBROKER_FEE_BPS ?? 300),
  minFeeUsd: Number(process.env.VOTEBROKER_MIN_FEE_USD ?? 0.05),
  feePostAuthor: process.env.VOTEBROKER_FEE_POST_AUTHOR ?? "votebroker",
  warningAfterFailures: Number(process.env.VOTEBROKER_WARNING_AFTER_FAILURES ?? 2),
  pauseAfterFailures: Number(process.env.VOTEBROKER_PAUSE_AFTER_FAILURES ?? 4),
  freeUntilVoteUsd: Number(process.env.VOTEBROKER_FREE_UNTIL_VOTE_USD ?? 0.25),
  donationUntilVoteUsd: Number(process.env.VOTEBROKER_DONATION_UNTIL_VOTE_USD ?? 1),
  maxFeeVoteWeightBps: Number(process.env.VOTEBROKER_MAX_FEE_VOTE_WEIGHT_BPS ?? 2_000),
  graceConsecutiveFailures: Number(process.env.VOTEBROKER_GRACE_CONSECUTIVE_FAILURES ?? 2)
};

export const operatorConfig = {
  token: process.env.VOTEBROKER_OPERATOR_TOKEN ?? ""
};

// Fee settlement broadcasts a real vote on the user's behalf to pay the service
// fee. The billing flow is not yet validated end-to-end and there are no paying
// users, so it is OFF by default and must be explicitly enabled in production
// (VOTEBROKER_BILLING_ENABLED=true). This guarantees half-finished finance logic
// can never broadcast a fee vote by accident.
export const billingConfig = {
  enabled: process.env.VOTEBROKER_BILLING_ENABLED === "true"
};

// STEEM_NODE_URL may be a single URL or a comma-separated list of fallback
// nodes. dsteem's Client binds to one address (no built-in multi-node
// failover), so the broadcaster rotates through this list — see chain/steemBroadcaster.ts.
const DEFAULT_STEEM_NODES = [
  "https://api.steemit.com",
  "https://api.justyy.com",
  "https://api.steemitdev.com",
  "https://steemapi.boylikegirl.club",
];

function parseNodeList(raw: string | undefined): string[] {
  const list = (raw ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (list.length === 0) return DEFAULT_STEEM_NODES;
  // Append the known-good defaults as extra fallbacks (de-duplicated).
  return [...new Set([...list, ...DEFAULT_STEEM_NODES])];
}

export const steemNetworkConfig = {
  /** First configured node — kept for backward-compatibility with existing call sites. */
  nodeUrl: parseNodeList(process.env.STEEM_NODE_URL)[0],
  /** Full ordered failover list. */
  nodeUrls: parseNodeList(process.env.STEEM_NODE_URL),
  chainId: process.env.STEEM_CHAIN_ID ?? "0000000000000000000000000000000000000000000000000000000000000000",
  addressPrefix: process.env.STEEM_ADDRESS_PREFIX ?? "STM"
};

// Which opportunity model gates the CoPilot's operative decision (the
// `decision` column in vb_copilot_shadow_runs). v4 is the default since
// 2026-07-17 (ADR-008); COPILOT_DECISION_MODEL=v3 rolls back without a code
// change. Regardless of this flag, all models keep writing their own verdicts
// to vb_model_predictions, so the Modell-Arena stays comparable.
export const copilotConfig = {
  decisionModel: (process.env.COPILOT_DECISION_MODEL === "v3" ? "v3" : "v4") as "v3" | "v4",
  // Executor guardrails (Phase B1). Every autonomous broadcast must pass ALL of
  // these — they are deliberately env-tunable without a code change, but the
  // defaults are the contract: sustainable VP, bounded weight per vote.
  // There is deliberately NO fixed votes-per-day cap: how many votes fit in a
  // day follows from weight × available VP. The VP floor + resume threshold
  // form a hysteresis (pause below the floor, resume only after recovering to
  // the resume mark) so the executor doesn't flap right at the boundary.
  maxWeightBps: Number(process.env.COPILOT_MAX_WEIGHT_BPS ?? 7_500), // hard cap per vote (75 %, raised from 50 % on 2026-07-19)
  vpFloorBps:   Number(process.env.COPILOT_VP_FLOOR_BPS   ?? 8_000), // pause voting below 80 % VP
  vpResumeBps:  Number(process.env.COPILOT_VP_RESUME_BPS  ?? 8_300), // resume only at ≥ 83 % VP
  // Weight optimizer (B3): strategy weights are calibrated for the manual
  // vote plan and underspend VP badly when the copilot is the only voter
  // (regen outpaces spend, VP pins at 100 %, curation yield stays tiny —
  // and every hour spent AT 100 % wastes regen). The optimizer maps
  // v4-quality → relative strength and VP → overall generosity:
  //   w = g(vp) × (b + (maxWeightBps − b) × q)   with b = min(base, maxWeightBps)
  //   q = (pGood − threshold)/(1 − threshold)     quality above the v4 gate
  //   g = (vp − vpFloorBps)/(taperKnee − floor)   1 above the knee, 0 at floor
  // Vote strength on Steem is ∝ weight × current VP while cost is ∝ weight
  // only, so the healthy operating point is high VP with full regen spent —
  // NOT a draw-down to the floor. User-pinned rules (immer_voten) skip the
  // optimizer entirely and vote exactly as configured (up to 100 %).
  taperKneeBps: Number(process.env.COPILOT_TAPER_KNEE_BPS ?? 9_000),
  // Per-author concentration guard (2026-07-19). The old flat 10-votes/day cap
  // (removed 2026-07-18) throttled everything including the best authors; since
  // then nothing stops the executor from pouring votes onto one prolific poster
  // (posting farms publish every 30 min and would win by volume alone). The cap
  // is therefore per AUTHOR and quality-scaled: a candidate's v4 quality q (same
  // normalization as the weight optimizer) maps linearly from minPerDay at the
  // threshold to maxPerDay at pGood = 1. Rolling 24 h window (no timezone, no
  // midnight burst); pinned rules (immer_voten/inflow_snipe) are user intent
  // and exempt, exactly like the maxWeightBps clamp.
  authorCap: {
    minPerDay: Number(process.env.COPILOT_AUTHOR_CAP_MIN_PER_DAY ?? 5),
    maxPerDay: Number(process.env.COPILOT_AUTHOR_CAP_MAX_PER_DAY ?? 15),
  },
  // Author-yield layer (2026-07-26, ADR-009): realized curation efficiency per
  // author modulates the OPTIMIZER's v4-quality headroom — never the user's
  // strategy band, never pinned rules. Estimation is empirical-Bayes Normal
  // shrinkage over exponentially decayed observations (curation/authorYield.ts);
  // every mathematical parameter lives HERE, env-tunable, nothing per-author
  // hardcoded. multiplierFloor is the exploration floor: even authors with
  // proven-low yield keep that fraction of their quality boost, so they stay
  // measurable and can recover (bandit-style exploration reserve).
  yield: {
    halfLifeDays:          Number(process.env.COPILOT_YIELD_HALF_LIFE_DAYS   ?? 60),   // decay: observation weight 0.5^(age/halfLife)
    priorStrengthK:        Number(process.env.COPILOT_YIELD_PRIOR_STRENGTH   ?? 8),    // pseudo-votes pulling toward the global mean
    minEffectiveN:         Number(process.env.COPILOT_YIELD_MIN_EFFECTIVE_N  ?? 3),    // below → neutral multiplier 1
    minGlobalObservations: Number(process.env.COPILOT_YIELD_MIN_GLOBAL_OBS   ?? 30),   // voter needs this many realized votes at all
    multiplierFloor:       Number(process.env.COPILOT_YIELD_MULTIPLIER_FLOOR ?? 0.4),  // exploration floor on the quality boost
    multiplierCeil:        Number(process.env.COPILOT_YIELD_MULTIPLIER_CEIL  ?? 1.3),  // acceleration cap for proven authors
    winsorMultiple:        Number(process.env.COPILOT_YIELD_WINSOR_MULTIPLE  ?? 5),    // per-vote yield cap = multiple × decayed global median
  },
  // inflow_snipe (Phase 2, ADR-pending): front-run a predictable high-value
  // follow-up vote. Shadow-first — mode stays 'shadow' until one full payout
  // cycle confirms simulated vs. actual curation (manual go/no-go), then
  // INFLOW_SNIPE_MODE=live. Allowlist is deliberately a hard gate.
  snipe: {
    mode:            (process.env.INFLOW_SNIPE_MODE === "live" ? "live" : "shadow") as "shadow" | "live",
    allowlist:       (process.env.INFLOW_SNIPE_ALLOWLIST ?? "jan-philippvieth").split(",").map(s => s.trim()).filter(Boolean),
    // Snipe fire time = max(auction_end + auctionBufferSec, min_delay − margin).
    // The auction window is read from live chain config at startup — never hardcoded.
    auctionBufferSec: Number(process.env.INFLOW_SNIPE_AUCTION_BUFFER_SEC ?? 30),
    lateLimitSec:     Number(process.env.INFLOW_SNIPE_LATE_LIMIT_SEC     ?? 480),  // > this after post = too late (min observed inflow delay 8.7 min)
    pollSec:          Number(process.env.INFLOW_SNIPE_POLL_SEC           ?? 30),   // detection tick (posts come from the 90s PostScanner cache)
    refreshDays:      Number(process.env.INFLOW_SNIPE_REFRESH_DAYS       ?? 7),    // weekly stats refresh (user decision 2026-07-18)
    minHitRate:       0.8,   // below → auto-downgrade to not snipeable
    minDelayFloorMin: 6,     // inflow vote ever observed faster → not snipeable
  },
};

export const broadcastConfig = {
  account: process.env.VOTEBROKER_BROADCAST_ACCOUNT ?? "votebroker",
  postingWif: process.env.VOTEBROKER_POSTING_WIF ?? "",
  manualTokenFallback: process.env.VOTEBROKER_MANUAL_TOKEN_FALLBACK === "true"
};
