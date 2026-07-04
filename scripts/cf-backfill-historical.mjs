/**
 * Phase 1 (v5-Plan) — Historical counterfactual label backfill.
 *
 * Labels ALL already-resolved shadow candidate rows (would_vote / skip_score /
 * skip_budget) with counterfactual curation SP. Steem retains active_votes after
 * payout, so settled posts are fully reconstructable. New resolutions are labeled
 * live by shadowOutcomeResolverJob; this one-shot covers the pre-existing 66k rows.
 *
 * Math mirrors apps/api/src/chain/counterfactualCuration.ts (sqrt_v1).
 * Requires: my_vote_rshares calibration present (run cf-backfill-validate.mjs first).
 * Usage: node scripts/cf-backfill-historical.mjs
 */

import Database from '/opt/votebroker-modern/node_modules/better-sqlite3/lib/index.js';

const DB_PATH  = '/var/lib/docker/volumes/votebroker_data/_data/votebroker.db';
const NODE_URL = 'https://api.steemit.com';
const RATE_MS  = 250;

const CURATION_FACTOR = 0.20;
const AUCTION_WINDOW_MIN = 5;
const C_MIN_AGE_MIN = 6;
const CF_METHOD = 'sqrt_v1_backfill';

const db = new Database(DB_PATH);

async function getContent(author, permlink) {
  const res = await fetch(NODE_URL, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_content', params: [author, permlink], id: 1 }),
  });
  return (await res.json()).result;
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
  // Settled at zero → real negative label (cf = 0), not missing data.
  if (!(payout > 0)) return { sp: 0, share: 0, zero: true };
  if (!(sbdPerSteem > 0) || !(myRshares > 0)) return null;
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

// Voter calibration: rshares per weight-bps at full VP (median of real votes).
// Fallback: the voter's votes observed in settled snapshots (VP unknown → median absorbs).
function rUnitFor(voter) {
  const rows = db.prepare(`
    SELECT my_vote_rshares AS r, weight_bps AS wbps, vp_at_vote_bps AS vp
    FROM vb_global_vote_outcomes
    WHERE voter = ? AND my_vote_rshares > 0 AND weight_bps > 0
    ORDER BY voted_at DESC LIMIT 50
  `).all(voter);
  if (rows.length >= 3) {
    const u = median(rows.map(x => x.r / (x.wbps * (x.vp > 0 ? x.vp / 10000 : 1))));
    if (Number.isFinite(u) && u > 0) return u;
  }
  const snap = db.prepare(`
    SELECT CAST(json_extract(je.value,'$.r') AS REAL) AS r,
           CAST(json_extract(je.value,'$.p') AS REAL) AS p
    FROM vb_post_vote_snapshots s, json_each(s.votes_json) je
    WHERE json_extract(je.value,'$.v') = ?
      AND CAST(json_extract(je.value,'$.r') AS REAL) > 0
      AND CAST(json_extract(je.value,'$.p') AS REAL) > 0
    ORDER BY s.captured_at DESC LIMIT 100
  `).all(voter);
  if (snap.length < 3) return null;
  const u = median(snap.map(x => x.r / x.p));
  return Number.isFinite(u) && u > 0 ? u : null;
}

// SBD/STEEM: per-post rate unknown historically → median of enrichment-time rates.
const sbdPerSteem = db.prepare(`
  SELECT estimation_sbd_per_steem AS x FROM vb_global_vote_outcomes
  WHERE estimation_sbd_per_steem > 0
`).all().map(r => r.x);
const SBD = median(sbdPerSteem) || 4;
console.log(`sbdPerSteem (median): ${SBD.toFixed(3)}`);

const posts = db.prepare(`
  SELECT author, permlink, COUNT(*) AS n
  FROM vb_copilot_shadow_runs
  WHERE outcome_status='resolved' AND decision IN ('would_vote','skip_score','skip_budget')
    AND cf_curation_sp IS NULL AND author IS NOT NULL AND permlink IS NOT NULL
  GROUP BY author, permlink ORDER BY MAX(run_at) DESC
`).all();
console.log(`Unique posts: ${posts.length}`);

const rowsForPost = db.prepare(`
  SELECT id, username, suggested_weight_bps, vp_bps_at_run, run_at
  FROM vb_copilot_shadow_runs
  WHERE author = ? AND permlink = ?
    AND decision IN ('would_vote','skip_score','skip_budget')
    AND cf_curation_sp IS NULL AND suggested_weight_bps IS NOT NULL
`);
const updCf = db.prepare(`
  UPDATE vb_copilot_shadow_runs
  SET cf_curation_sp = ?, cf_share = ?, cf_method = ?, cf_computed_at = datetime('now')
  WHERE id = ?
`);
const insSnap = db.prepare(`
  INSERT OR REPLACE INTO vb_post_vote_snapshots
    (author, permlink, post_created_at, final_payout_sbd, vote_count, votes_json, captured_at)
  VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
`);

const rUnits = new Map();
let labeled = 0, postsDone = 0, skipped = 0;

const getSnap = db.prepare(`
  SELECT post_created_at, final_payout_sbd, votes_json
  FROM vb_post_vote_snapshots WHERE author = ? AND permlink = ?
`);

for (const { author, permlink } of posts) {
  try {
    // Prefer stored snapshot (no chain call); fetch only when missing.
    let created, payout, votes;
    const cached = getSnap.get(author, permlink);
    if (cached?.votes_json && cached.post_created_at) {
      created = cached.post_created_at;
      payout  = cached.final_payout_sbd ?? 0;
      votes   = JSON.parse(cached.votes_json);
    } else {
      const post = await getContent(author, permlink);
      await new Promise(r => setTimeout(r, RATE_MS));
      if (!post?.author || !post.created) { skipped++; continue; }
      created = post.created;
      votes = (post.active_votes ?? []).map(v => ({
        v: v.voter, r: Number(v.rshares) || 0, w: Number(v.weight) || 0,
        p: Number(v.percent) || 0, t: v.time,
      }));
      payout = (parseFloat(post.total_payout_value) || 0) + (parseFloat(post.curator_payout_value) || 0);
      if (votes.length) insSnap.run(author, permlink, created, payout, votes.length, JSON.stringify(votes));
    }
    if (!votes.length && payout > 0) { skipped++; continue; }

    for (const row of rowsForPost.all(author, permlink)) {
      if (!rUnits.has(row.username)) rUnits.set(row.username, rUnitFor(row.username));
      const rUnit = rUnits.get(row.username);
      if (rUnit == null) continue;
      const vpFactor = row.vp_bps_at_run > 0 ? row.vp_bps_at_run / 10000 : 1;
      const cf = computeCf({
        votes, createdIso: created, payout,
        myRshares: rUnit * row.suggested_weight_bps * vpFactor,
        myTimeIso: row.run_at, sbdPerSteem: SBD,
      });
      if (cf) {
        updCf.run(
          Math.round(cf.sp * 1e6) / 1e6, Math.round(cf.share * 1e6) / 1e6,
          cf.zero ? 'sqrt_v1_zero' : CF_METHOD, row.id,
        );
        labeled++;
      }
    }
    postsDone++;
    if (postsDone % 100 === 0) console.log(`  …${postsDone}/${posts.length} posts, ${labeled} rows labeled`);
  } catch { skipped++; }
}

console.log(`\nDone: ${postsDone} posts processed, ${labeled} shadow rows labeled, ${skipped} skipped`);
db.close();
