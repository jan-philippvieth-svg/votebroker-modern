import { getDb } from "../db/index.js";
import { createSteemClient } from "../chain/steemBroadcaster.js";

const INTERVAL_MS = 15 * 60 * 1_000; // 15 minutes

let _timer: ReturnType<typeof setTimeout> | null = null;
let _started = false;

function parseAmount(value: unknown): number {
  return parseFloat(String(value).split(" ")[0]);
}

function calcVpBps(account: {
  voting_manabar?:           { current_mana: string | number; last_update_time: number };
  vesting_shares?:           string;
  delegated_vesting_shares?: string;
  received_vesting_shares?:  string;
}): number | null {
  if (!account.voting_manabar) return null;
  const mb       = account.voting_manabar;
  const vests    = parseFloat(String(account.vesting_shares             ?? "0").split(" ")[0]);
  const delg     = parseFloat(String(account.delegated_vesting_shares   ?? "0").split(" ")[0]);
  const recv     = parseFloat(String(account.received_vesting_shares    ?? "0").split(" ")[0]);
  const effMicro = (vests - delg + recv) * 1_000_000;
  if (effMicro <= 0) return null;
  const stored   = Number(mb.current_mana);
  const nowSec   = Math.floor(Date.now() / 1_000);
  const regen    = ((nowSec - mb.last_update_time) / (5 * 86_400)) * effMicro;
  const cur      = Math.min(effMicro, stored + regen);
  return Math.round((cur / effMicro) * 10_000);
}

// Median SBD/STEEM from the witness feed history (per-unit entries) — same
// approach as chain/steemAccount.ts, kept local to avoid an import cycle.
function medianPriceFromHistory(priceHistory: Array<{ base: string; quote: string }>): number {
  const prices = priceHistory
    .slice(-21)
    .map(p => {
      const b = parseAmount(p.base);
      const q = parseAmount(p.quote);
      return q > 0 ? b / q : 0;
    })
    .filter(p => p > 0 && p < 10);
  if (prices.length === 0) return 0.05;
  prices.sort((a, b) => a - b);
  return prices[Math.floor(prices.length / 2)];
}

// Chain context needed to turn VESTS into SP and a vote into USD. Fetched once
// per sampler run and shared by all accounts of that run.
interface ChainContext {
  steemPerVests: number;   // total_vesting_fund_steem / total_vesting_shares
  rewardBalance: number;   // reward fund STEEM
  recentClaims:  number;
  sbdPerSteem:   number;
}

async function fetchChainContext(client: ReturnType<typeof createSteemClient>): Promise<ChainContext | null> {
  try {
    const [globalProps, rewardFund, feedHistory] = await Promise.all([
      client.database.getDynamicGlobalProperties(),
      client.database.call("get_reward_fund", ["post"]) as Promise<{
        reward_balance: string; recent_claims: string;
      }>,
      client.database.call("get_feed_history", []) as Promise<{
        price_history: Array<{ base: string; quote: string }>;
      }>,
    ]);
    const totalVestingFundSteem = parseAmount(globalProps.total_vesting_fund_steem);
    const totalVestingShares    = parseAmount(globalProps.total_vesting_shares);
    if (totalVestingShares <= 0) return null;
    return {
      steemPerVests: totalVestingFundSteem / totalVestingShares,
      rewardBalance: parseAmount(rewardFund.reward_balance),
      recentClaims:  parseFloat(rewardFund.recent_claims),
      sbdPerSteem:   medianPriceFromHistory(feedHistory.price_history ?? []),
    };
  } catch {
    return null;
  }
}

export async function runVpSampler(log: typeof console = console): Promise<void> {
  const db = getDb();

  // Collect distinct usernames with non-expired sessions
  const rows = db.prepare(
    "SELECT DISTINCT username FROM sessions WHERE expiry > datetime('now')"
  ).all() as Array<{ username: string }>;

  if (rows.length === 0) return;

  const usernames = rows.map(r => r.username);
  const client    = createSteemClient();
  const sampledAt = new Date().toISOString();

  let accounts: Array<{
    name:                      string;
    vesting_shares?:           string;
    delegated_vesting_shares?: string;
    received_vesting_shares?:  string;
    voting_manabar?:           { current_mana: string | number; last_update_time: number };
  }>;

  try {
    accounts = await client.database.getAccounts(usernames) as typeof accounts;
  } catch (err) {
    log.warn("[VpSampler] getAccounts failed:", err);
    return;
  }

  // Without chain context we cannot produce correct SP/USD values; skipping the
  // sample beats persisting VESTS-as-SP again (the pre-2026-07-26 bug).
  const ctx = await fetchChainContext(client);
  if (!ctx) {
    log.warn("[VpSampler] chain context unavailable (global props / reward fund) — skipping sample");
    return;
  }

  const insert = db.prepare(`
    INSERT OR REPLACE INTO vb_vp_snapshots (username, sampled_at, vp_bps, sp_approx, full_vote_usd)
    VALUES (?, ?, ?, ?, ?)
  `);

  const insertMany = db.transaction((accs: typeof accounts) => {
    for (const acc of accs) {
      const vpBps = calcVpBps(acc);
      if (vpBps === null) continue;
      const vests    = parseFloat(String(acc.vesting_shares ?? "0").split(" ")[0]);
      const delg     = parseFloat(String(acc.delegated_vesting_shares ?? "0").split(" ")[0]);
      const recv     = parseFloat(String(acc.received_vesting_shares  ?? "0").split(" ")[0]);
      const effVests = vests - delg + recv;
      const spApprox = Math.round(effVests * ctx.steemPerVests * 1_000) / 1_000;
      // rshares of a 100%-weight vote at 100% VP (see chain/steemAccount.ts:
      // effective vests in micro units / max_vote_denom, validated ~3%), then
      // through the reward fund and the median feed price into USD.
      const MAX_VOTE_DENOM  = 50; // vote_power_reserve_rate (10) × regen days (5)
      const rsharesFull     = Math.floor((effVests * 1_000_000) / MAX_VOTE_DENOM);
      const fullVoteUsd     = ctx.recentClaims > 0
        ? Math.round((rsharesFull / ctx.recentClaims) * ctx.rewardBalance * ctx.sbdPerSteem * 10_000) / 10_000
        : null;
      insert.run(acc.name, sampledAt, vpBps, spApprox, fullVoteUsd);
    }
  });

  insertMany(accounts);
  log.info(`[VpSampler] Sampled VP for ${accounts.length} user(s) at ${sampledAt}`);
}

export function startVpSampler(log: typeof console = console): void {
  if (_started) return;
  _started = true;

  function schedule(): void {
    _timer = setTimeout(async () => {
      try { await runVpSampler(log); } catch (err) { log.warn("[VpSampler] error:", err); }
      schedule();
    }, INTERVAL_MS);
  }

  // Run once immediately so we have data right away, then schedule repeating
  runVpSampler(log).catch(err => log.warn("[VpSampler] initial run error:", err));
  schedule();
  log.info(`[VpSampler] Started — sampling every ${INTERVAL_MS / 60_000} min`);
}

export function stopVpSampler(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _started = false;
}
