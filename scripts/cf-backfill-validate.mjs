/**
 * Phase 1 (v5-Plan) — Counterfactual bootstrap + gold validation.
 *
 * 1. BACKFILL: for the voter's realized votes (vb_global_vote_outcomes), fetch the
 *    settled active_votes from chain, persist my_vote_rshares/my_vote_weight
 *    (calibration basis for counterfactualCuration.ts) and the full vote snapshot
 *    into vb_post_vote_snapshots.
 * 2. VALIDATE: on each of those posts, REMOVE our own vote and compute the
 *    counterfactual curation SP for a hypothetical vote at the actual vote time —
 *    then compare against the actually realized curation SP. This is the gold
 *    test of the sqrt-curve counterfactual before v5 trains on such labels.
 *
 * Math mirrors apps/api/src/chain/counterfactualCuration.ts (sqrt_v1).
 * Usage: node scripts/cf-backfill-validate.mjs [--limit N]
 */

import Database from '/opt/votebroker-modern/node_modules/better-sqlite3/lib/index.js';

const DB_PATH  = '/var/lib/docker/volumes/votebroker_data/_data/votebroker.db';
const NODE_URL = 'https://api.steemit.com';
const RATE_MS  = 250;
const LIMIT    = Number(process.argv.find((a, i, arr) => arr[i - 1] === '--limit') ?? 150);

const CURATION_FACTOR = 0.20;
const AUCTION_WINDOW_MIN = 5;
const C_MIN_AGE_MIN = 6;

const db = new Database(DB_PATH);

async function getContent(author, permlink) {
  const res = await fetch(NODE_URL, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_content', params: [author, permlink], id: 1 }),
  });
  const j = await res.json();
  return j.result;
}

const ms = iso => new Date(iso.endsWith('Z') ? iso : iso + 'Z').getTime();
const median = xs => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m-1]+s[m])/2) : NaN; };
const auctionPenalty = age => age >= AUCTION_WINDOW_MIN ? 1 : age <= 0 ? 0 : age / AUCTION_WINDOW_MIN;

function estimateCurveC(votes, createdIso) {
  const created = ms(createdIso);
  const sorted = votes.filter(v => v.r > 0 && v.w > 0).sort((a, b) => ms(a.t) - ms(b.t));
  let R = 0; const cs = [];
  for (const v of sorted) {
    const age = (ms(v.t) - created) / 60000;
    const d = Math.sqrt(R + v.r) - Math.sqrt(R);
    if (age >= C_MIN_AGE_MIN && d > 0) cs.push(v.w / d);
    R += v.r;
  }
  return median(cs);
}

function computeCf({ votes, createdIso, payout, myRshares, myTimeIso, sbdPerSteem }) {
  if (!(payout > 0) || !(sbdPerSteem > 0) || !(myRshares > 0)) return null;
  const C = estimateCurveC(votes, createdIso);
  if (!Number.isFinite(C) || C <= 0) return null;
  const myMs = ms(myTimeIso);
  let rBefore = 0, sumW = 0;
  for (const v of votes) {
    if (v.r > 0 && ms(v.t) < myMs) rBefore += v.r;
    if (v.w > 0) sumW += v.w;
  }
  const age = (myMs - ms(createdIso)) / 60000;
  const wMe = C * (Math.sqrt(rBefore + myRshares) - Math.sqrt(rBefore)) * auctionPenalty(age);
  if (!(wMe > 0)) return null;
  const share = wMe / (sumW + wMe);
  return { sp: payout * CURATION_FACTOR * share / sbdPerSteem, share };
}

// ── Rows: realized votes of all voters ────────────────────────────────────────
const rows = db.prepare(`
  SELECT voter, author, permlink, voted_at, weight_bps, vp_at_vote_bps,
         realized_curation_sp, estimation_sbd_per_steem
  FROM vb_global_vote_outcomes
  WHERE realized_curation_sp IS NOT NULL AND realized_curation_sp > 0
    AND weight_bps > 0 AND is_self_post = 0
  ORDER BY voted_at DESC LIMIT ?
`).all(LIMIT);

console.log(`Posts to process: ${rows.length}`);

const updGvo = db.prepare(`
  UPDATE vb_global_vote_outcomes SET my_vote_rshares = ?, my_vote_weight = ?
  WHERE voter = ? AND author = ? AND permlink = ?
`);
const insSnap = db.prepare(`
  INSERT OR REPLACE INTO vb_post_vote_snapshots
    (author, permlink, post_created_at, final_payout_sbd, vote_count, votes_json, captured_at)
  VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
`);

const sbdFallback = median(rows.map(r => r.estimation_sbd_per_steem).filter(x => x > 0)) || 4;
const results = [];
let backfilled = 0, snapshots = 0, skipped = 0;

for (const row of rows) {
  try {
    const post = await getContent(row.author, row.permlink);
    if (!post?.author) { skipped++; continue; }
    const votes = (post.active_votes ?? []).map(v => ({
      v: v.voter, r: Number(v.rshares) || 0, w: Number(v.weight) || 0,
      p: Number(v.percent) || 0, t: v.time,
    }));
    if (!votes.length || !post.created) { skipped++; continue; }

    const payout = (parseFloat(post.total_payout_value) || 0) + (parseFloat(post.curator_payout_value) || 0);
    insSnap.run(row.author, row.permlink, post.created, payout, votes.length, JSON.stringify(votes));
    snapshots++;

    const mine = votes.find(v => v.v === row.voter);
    if (mine && mine.r > 0) {
      updGvo.run(mine.r, mine.w, row.voter, row.author, row.permlink);
      backfilled++;

      // Gold validation: pretend we hadn't voted, re-derive our curation SP.
      const others = votes.filter(v => v.v !== row.voter);
      const sbd = row.estimation_sbd_per_steem > 0 ? row.estimation_sbd_per_steem : sbdFallback;
      const cf = computeCf({
        votes: others, createdIso: post.created, payout,
        myRshares: mine.r, myTimeIso: mine.t, sbdPerSteem: sbd,
      });
      if (cf) results.push({ real: row.realized_curation_sp, cf: cf.sp });
    }
  } catch (e) {
    skipped++;
  }
  await new Promise(r => setTimeout(r, RATE_MS));
  if ((snapshots + skipped) % 25 === 0) console.log(`  …${snapshots} snapshots, ${backfilled} calibration rows`);
}

console.log(`\nBackfill: ${backfilled} my_vote_rshares rows, ${snapshots} snapshots, ${skipped} skipped`);

if (results.length >= 10) {
  const ratios = results.map(x => x.cf / x.real).sort((a, b) => a - b);
  const apes   = results.map(x => Math.abs(x.cf - x.real) / x.real);
  const mae    = results.reduce((s, x) => s + Math.abs(x.cf - x.real), 0) / results.length;
  console.log(`\n=== GOLD VALIDATION (counterfactual vs realized, n=${results.length}) ===`);
  console.log(`median(cf/real): ${median(ratios).toFixed(3)}   (weight-model baseline: 1.123)`);
  console.log(`median APE:      ${(median(apes) * 100).toFixed(1)}%  (weight-model baseline: 18.8%)`);
  console.log(`MAE:             ${mae.toFixed(4)} SP`);
  console.log(`p10/p90 ratio:   ${ratios[Math.floor(ratios.length*0.1)].toFixed(3)} / ${ratios[Math.floor(ratios.length*0.9)].toFixed(3)}`);
} else {
  console.log('Too few validation samples.');
}
db.close();
