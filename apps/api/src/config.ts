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
  maxWeightBps: Number(process.env.COPILOT_MAX_WEIGHT_BPS ?? 5_000), // hard cap per vote (50 %)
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
};

export const broadcastConfig = {
  account: process.env.VOTEBROKER_BROADCAST_ACCOUNT ?? "votebroker",
  postingWif: process.env.VOTEBROKER_POSTING_WIF ?? "",
  manualTokenFallback: process.env.VOTEBROKER_MANUAL_TOKEN_FALLBACK === "true"
};
