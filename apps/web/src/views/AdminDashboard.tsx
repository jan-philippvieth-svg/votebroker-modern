import { useEffect, useRef, useState } from "react";
import { todayString } from "@votebroker/domain";
import {
  captureScreenshots, ContentValidationError, deleteDraft, editDraftContent, fixScreenshotUrls,
  generateDevlogContent, generatePromoPost, getAdminCockpit, getContentDrafts, getContentPreview,
  injectScreenshots, listScreenshots, publishDraft, triggerFeePost, updateDraftStatus,
  fetchLiveVoteReport,
  fetchShadowOutcomes, triggerShadowOutcomeResolver,
  fetchAuthorTrust,
  fetchSystemMetrics,
  type AdminCockpit, type AuthSession, type BroadcastEntry,
  type ContentDraft, type ContentListResponse, type ContentQueueItem,
  type DraftStatus, type FeePostLogEntry, type PromoLocale, type PublishResult, type ScreenshotFile,
  type LiveVoteReport, type ModelErrorMetrics, type DelayVsPostBucket,
  type VoteScatterPoint,
  type ShadowOutcomes, type ShadowMissedPost,
  type MatchedComparison, type MatchedModelSide, type MatchedCellStats,
  type AuthorTrustRanking, type AuthorTrustEntry,
  type SystemMetrics,
  PROMO_LOCALES,
} from "../api";

export const ADMIN_USERNAME = "jan-philippvieth";
export function isAdmin(session: AuthSession | null): boolean {
  return session?.user.username === ADMIN_USERNAME;
}

// ── Design tokens ─────────────────────────────────────────────────────────────
const C = { ok: "#16a34a", warn: "#d97706", err: "#dc2626", info: "#2563eb", purple: "#7c3aed", dim: "#607078", bg1: "#f4f7f8", bg2: "#ffffff", border: "#dde8ed", text: "#17202a" };
const card: React.CSSProperties = { background: C.bg2, border: `1px solid ${C.border}`, borderRadius: "12px", padding: "1rem 1.25rem", boxShadow: "0 2px 8px rgba(17,37,45,0.06)" };
const lbl: React.CSSProperties  = { color: C.dim, fontSize: "0.71rem", textTransform: "uppercase" as const, letterSpacing: "0.5px", fontWeight: 600 };
const tagStyle = (col: string): React.CSSProperties => ({ background: col + "22", color: col, border: `1px solid ${col}55`, borderRadius: "4px", padding: "0.05rem 0.4rem", fontSize: "0.68rem", fontWeight: 600, whiteSpace: "nowrap" as const });
const btnStyle = (col = C.border): React.CSSProperties => ({ background: col + "22", border: `1px solid ${col}`, borderRadius: "5px", color: col === C.border ? C.dim : col, cursor: "pointer" as const, fontSize: "0.77rem", padding: "0.25rem 0.6rem", fontWeight: 500 });

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtAge(iso: string): string {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1)    return "just now";
  if (m < 60)   return `${m}m ago`;
  if (m < 1440) return `${Math.round(m/60)}h ago`;
  return `${Math.round(m/1440)}d ago`;
}
function fmtUptime(s: number): string {
  const h = Math.floor(s/3600), mi = Math.floor((s%3600)/60);
  return h > 0 ? `${h}h ${mi}m` : `${mi}m`;
}
function shortTx(tx: string | null): string { return tx ? tx.slice(0,8)+"…"+tx.slice(-4) : "—"; }
function steemitUrl(author: string, permlink: string): string { return `https://steemit.com/@${author}/${permlink}`; }

// ── Sparkline SVG ─────────────────────────────────────────────────────────────
function Sparkline({ data, color = C.info, height = 28, width = 72 }: { data: number[]; color?: string; height?: number; width?: number }) {
  if (!data || data.length < 2) return <span style={{ color: C.border, fontSize: "0.7rem" }}>—</span>;
  const max = Math.max(...data, 1), min = Math.min(...data, 0), range = max - min || 1;
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width;
    const y = height - ((v - min) / range) * (height - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  return (
    <svg width={width} height={height} style={{ overflow: "visible", display: "block" }}>
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

// ── Discovery vs. Curation scatter ────────────────────────────────────────────
// X = vote delay (log), Y = post final payout (log), colour = realized curation SP.
// Hand-rolled SVG (no chart lib in this project) — matches the Sparkline approach.
function DiscoveryScatter({ points }: { points: VoteScatterPoint[] }) {
  if (points.length < 3) {
    return <p style={{ color: C.dim, fontSize: "0.82rem" }}>Zu wenig Datenpunkte für eine Streuung (min. 3).</p>;
  }
  const W = 660, H = 340, padL = 52, padR = 14, padT = 12, padB = 40;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const log = (v: number) => Math.log10(Math.max(v, 1e-6));

  const xRaw = points.map(p => Math.max(5, p.delayMinutes));
  const yRaw = points.map(p => Math.max(0.1, p.finalPayoutSbd));
  const xMin = log(Math.min(...xRaw)), xMax = log(Math.max(...xRaw));
  const yMin = log(Math.min(...yRaw)), yMax = log(Math.max(...yRaw));
  const xScale = (v: number) => padL + (log(Math.max(5, v)) - xMin) / (xMax - xMin || 1) * plotW;
  const yScale = (v: number) => padT + plotH - (log(Math.max(0.1, v)) - yMin) / (yMax - yMin || 1) * plotH;

  const sps = points.map(p => p.curationSp);
  const spMin = Math.min(...sps), spMax = Math.max(...sps);
  // colour ramp: low SP = blue (#2563eb) → high SP = red (#dc2626)
  const ramp = (sp: number) => {
    const t = (sp - spMin) / (spMax - spMin || 1);
    const lerp = (a: number, b: number) => Math.round(a + (b - a) * t);
    return `rgb(${lerp(37, 220)},${lerp(99, 38)},${lerp(235, 38)})`;
  };

  const xTicks = [5, 15, 30, 60, 360, 1440, 4320, 10080]
    .filter(t => t >= Math.min(...xRaw) - 0.001 && t <= Math.max(...xRaw) + 0.001)
    .map(t => ({ v: t, label: t < 60 ? `${t}m` : t < 1440 ? `${t / 60}h` : `${t / 1440}d` }));
  const yTicks = [1, 5, 10, 25, 50, 100, 250, 500]
    .filter(t => t >= Math.min(...yRaw) - 0.001 && t <= Math.max(...yRaw) + 0.001);

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: W, display: "block" }}>
        {/* axes */}
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke={C.border} strokeWidth="1" />
        <line x1={padL} y1={padT + plotH} x2={padL + plotW} y2={padT + plotH} stroke={C.border} strokeWidth="1" />
        {yTicks.map(t => (
          <g key={`y${t}`}>
            <line x1={padL} y1={yScale(t)} x2={padL + plotW} y2={yScale(t)} stroke={C.border} strokeWidth="0.5" strokeDasharray="2 3" />
            <text x={padL - 6} y={yScale(t) + 3} textAnchor="end" fontSize="9" fill={C.dim}>{t}</text>
          </g>
        ))}
        {xTicks.map(t => (
          <text key={`x${t.v}`} x={xScale(t.v)} y={padT + plotH + 14} textAnchor="middle" fontSize="9" fill={C.dim}>{t.label}</text>
        ))}
        {/* points */}
        {points.map((p, i) => (
          <circle key={i} cx={xScale(Math.max(5, p.delayMinutes))} cy={yScale(p.finalPayoutSbd)}
            r="2.6" fill={ramp(p.curationSp)} fillOpacity="0.62" />
        ))}
        {/* axis titles */}
        <text x={padL + plotW / 2} y={H - 4} textAnchor="middle" fontSize="9.5" fill={C.dim}>Vote-Delay (log)</text>
        <text x={12} y={padT + plotH / 2} textAnchor="middle" fontSize="9.5" fill={C.dim}
          transform={`rotate(-90 12 ${padT + plotH / 2})`}>Post-Payout SBD (log)</text>
      </svg>
      {/* colour legend */}
      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.4rem", fontSize: "0.72rem", color: C.dim }}>
        <span>Curation-SP {spMin.toFixed(3)}</span>
        <span style={{ flex: "0 0 120px", height: "8px", borderRadius: "4px", background: "linear-gradient(90deg, rgb(37,99,235), rgb(220,38,38))" }} />
        <span>{spMax.toFixed(3)}</span>
        <span style={{ marginLeft: "0.5rem" }}>· {points.length} Votes</span>
      </div>
    </div>
  );
}

// ── Status badge ──────────────────────────────────────────────────────────────
function Badge({ status }: { status: string }) {
  const col = status === "success" || status === "published" || status === "ok" ? C.ok
    : status === "blocked" || status === "failed" || status === "down" ? C.err
    : status === "skipped" || status === "scheduled" || status === "slow" ? C.warn
    : status === "reviewed" || status === "approved" ? C.info
    : C.dim;
  return <span style={tagStyle(col)}>{status}</span>;
}

// ── KPI Card ──────────────────────────────────────────────────────────────────
function KpiCard({ label, value, sub, color = C.info, trend, onClick }: {
  label: string; value: string | number; sub?: string; color?: string; trend?: number[]; onClick?: () => void;
}) {
  return (
    <div style={{ ...card, cursor: onClick ? "pointer" : "default", minWidth: "130px", flex: 1 }} onClick={onClick}>
      <p style={{ ...lbl, margin: "0 0 0.25rem" }}>{label}</p>
      <div style={{ color: C.text, fontSize: "1.5rem", fontWeight: 700, lineHeight: 1, marginBottom: "0.2rem" }}>{value}</div>
      {sub && <p style={{ color: C.dim, fontSize: "0.72rem", margin: 0 }}>{sub}</p>}
      {trend && trend.length > 1 && <div style={{ marginTop: "0.4rem" }}><Sparkline data={trend} color={color} height={24} /></div>}
    </div>
  );
}

// ── Broadcasts table ──────────────────────────────────────────────────────────
function BroadcastsTable({ rows }: { rows: BroadcastEntry[] }) {
  if (!rows.length) return <p style={{ color: C.border, fontSize: "0.82rem" }}>No broadcasts recorded yet.</p>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.77rem" }}>
        <thead>
          <tr style={{ color: C.dim, fontSize: "0.68rem", textTransform: "uppercase" as const }}>
            {["Status","Account","Author","Permlink","Weight","TX","Time"].map(h => (
              <th key={h} style={{ textAlign: "left", padding: "0.25rem 0.5rem", fontWeight: 600 }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 25).map(r => (
            <tr key={r.id} style={{ borderTop: `1px solid ${C.border}` }}>
              <td style={{ padding: "0.3rem 0.5rem" }}><Badge status={r.status} /></td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.info }}>@{r.username}</td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.dim }}>{r.author ? `@${r.author}` : "—"}</td>
              <td style={{ padding: "0.3rem 0.5rem", maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                {r.author && r.permlink ? (
                  <a href={steemitUrl(r.author, r.permlink)} target="_blank" rel="noreferrer" style={{ color: C.info }}>{r.permlink.slice(0,30)}…</a>
                ) : <span style={{ color: C.border }}>—</span>}
              </td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.text }}>{r.weightBps ? `${(r.weightBps/100).toFixed(1)}%` : "—"}</td>
              <td style={{ padding: "0.3rem 0.5rem", fontFamily: "monospace" }}>
                {r.transactionId ? (
                  <a href={`https://steemd.com/tx/${r.transactionId}`} target="_blank" rel="noreferrer" style={{ color: C.ok }}>{shortTx(r.transactionId)}</a>
                ) : r.status === "blocked" && r.detail ? (
                  <span style={{ color: C.err, maxWidth: "120px", display: "inline-block", overflow: "hidden", textOverflow: "ellipsis" }} title={r.detail}>
                    {r.detail.slice(0, 30)}…
                  </span>
                ) : <span style={{ color: C.border }}>—</span>}
              </td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.dim, whiteSpace: "nowrap" as const }}>{fmtAge(r.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Content queue table ───────────────────────────────────────────────────────
function ContentQueueTable({ rows }: { rows: ContentQueueItem[] }) {
  if (!rows.length) return <p style={{ color: C.border, fontSize: "0.82rem" }}>No drafts yet. Run <code>npm run devlog:today</code>.</p>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.77rem" }}>
        <thead>
          <tr style={{ color: C.dim, fontSize: "0.68rem", textTransform: "uppercase" as const }}>
            {["Status","File","Title","Updated","TX / Notes"].map(h => (
              <th key={h} style={{ textAlign: "left", padding: "0.25rem 0.5rem", fontWeight: 600 }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.filename} style={{ borderTop: `1px solid ${C.border}` }}>
              <td style={{ padding: "0.3rem 0.5rem" }}><Badge status={r.status} /></td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.dim, fontSize: "0.7rem" }}>{r.filename.replace("2026-05-31-","")}</td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.text, maxWidth: "200px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{r.title || "—"}</td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.dim, whiteSpace: "nowrap" as const }}>{fmtAge(r.updated_at)}</td>
              <td style={{ padding: "0.3rem 0.5rem", fontSize: "0.7rem" }}>
                {r.publish_tx_id && r.published_permlink ? (
                  <a href={steemitUrl("votebroker", r.published_permlink)} target="_blank" rel="noreferrer" style={{ color: C.ok, fontFamily: "monospace" }}>{shortTx(r.publish_tx_id)}</a>
                ) : r.scheduled_for ? (
                  <span style={{ color: C.purple }}>📅 {new Date(r.scheduled_for).toLocaleString("en-GB", { timeZone: "UTC", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                ) : r.failed_reason ? (
                  <span style={{ color: C.err }} title={r.failed_reason}>✗ {r.failed_reason.slice(0,40)}</span>
                ) : <span style={{ color: C.border }}>—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Fee post log table ────────────────────────────────────────────────────────
function FeePostLogTable({ rows }: { rows: FeePostLogEntry[] }) {
  if (!rows.length) return <p style={{ color: C.border, fontSize: "0.82rem" }}>Scheduler started — first run at 01:00 UTC.</p>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.2rem" }}>
      {rows.map((r, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: "0.75rem", fontSize: "0.77rem" }}>
          <Badge status={r.status} />
          <span style={{ color: C.dim }}>{r.dateStr}</span>
          {r.permlink ? (
            <a href={steemitUrl("votebroker", r.permlink)} target="_blank" rel="noreferrer" style={{ color: C.info }}>@votebroker/{r.permlink.slice(-12)}</a>
          ) : <span style={{ color: C.border }}>—</span>}
          {r.error && <span style={{ color: C.err, fontSize: "0.7rem" }} title={r.error}>✗ {r.error.slice(0,50)}</span>}
          <span style={{ color: C.dim, marginLeft: "auto" }}>{fmtAge(r.executedAt)}</span>
        </div>
      ))}
    </div>
  );
}

// ── Health card ───────────────────────────────────────────────────────────────
function HealthCard({ label, status, detail }: { label: string; status: "ok" | "warn" | "err" | "info"; detail: string }) {
  const col = { ok: C.ok, warn: C.warn, err: C.err, info: C.info }[status];
  const icon = { ok: "✓", warn: "⚠", err: "✗", info: "●" }[status];
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.4rem 0.6rem", background: col + "11", border: `1px solid ${col}33`, borderRadius: "5px", fontSize: "0.78rem" }}>
      <span style={{ color: col, fontWeight: 700, fontSize: "0.85rem" }}>{icon}</span>
      <span style={{ color: C.text, fontWeight: 600, minWidth: "110px" }}>{label}</span>
      <span style={{ color: C.dim }}>{detail}</span>
    </div>
  );
}

// ── Mini bar chart (SVG) ──────────────────────────────────────────────────────
function BarChart({ data, colorFn, keyFn, valFn, label }: {
  data: unknown[]; colorFn: (d: unknown) => string; keyFn: (d: unknown) => string; valFn: (d: unknown) => number; label: string;
}) {
  if (!data.length) return <p style={{ color: C.border, fontSize: "0.77rem" }}>No data yet.</p>;
  const maxVal = Math.max(...data.map(d => valFn(d)), 1);
  return (
    <div>
      <p style={{ ...lbl, margin: "0 0 0.4rem" }}>{label}</p>
      <div style={{ display: "flex", alignItems: "flex-end", gap: "2px", height: "48px" }}>
        {data.slice(-14).map(d => {
          const h = Math.max(2, Math.round((valFn(d) / maxVal) * 44));
          return (
            <div key={keyFn(d)} title={`${keyFn(d)}: ${valFn(d)}`} style={{
              flex: 1, height: `${h}px`, background: colorFn(d), borderRadius: "2px 2px 0 0", minWidth: "4px"
            }} />
          );
        })}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: "2px", fontSize: "0.65rem", color: C.border }}>
        <span>{data.length > 0 ? keyFn(data[0]).slice(5) : ""}</span>
        <span>{data.length > 0 ? keyFn(data[data.length-1]).slice(5) : ""}</span>
      </div>
    </div>
  );
}

// ── Users table ───────────────────────────────────────────────────────────────
function UsersTable({ users }: { users: AdminCockpit["users"]["users"] }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.77rem" }}>
        <thead>
          <tr style={{ color: C.dim, fontSize: "0.68rem", textTransform: "uppercase" as const }}>
            {["User","Last seen","Consents","Strategy","Role"].map(h => (
              <th key={h} style={{ textAlign: "left", padding: "0.25rem 0.5rem", fontWeight: 600 }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {users.map(u => (
            <tr key={u.username} style={{ borderTop: `1px solid ${C.border}` }}>
              <td style={{ padding: "0.3rem 0.5rem" }}>
                <span style={{ color: u.isAdmin ? C.warn : C.info, fontWeight: u.isAdmin ? 700 : 400 }}>@{u.username}</span>
              </td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.dim, whiteSpace: "nowrap" as const }}>{fmtAge(u.lastSeen)}</td>
              <td style={{ padding: "0.3rem 0.5rem", color: C.text }}>{u.consentsGranted}</td>
              <td style={{ padding: "0.3rem 0.5rem" }}>
                {u.hasStrategy ? <span style={tagStyle(C.ok)}>✓ {u.strategyRules} rules</span> : <span style={{ color: C.border }}>—</span>}
              </td>
              <td style={{ padding: "0.3rem 0.5rem" }}>
                {u.isAdmin ? <span style={tagStyle(C.warn)}>Owner</span> : <span style={{ color: C.border }}>User</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Section panels ────────────────────────────────────────────────────────────

function OverviewSection({ d, session }: { d: AdminCockpit; session: AuthSession }) {
  const { kpis, analytics } = d;
  const voteSparkline = analytics.votesByDay.map(v => v.total);
  const successSparkline = analytics.votesByDay.map(v => v.success);
  const userSparkline = analytics.usersByDay.map(u => u.new_users);
  const successRate = kpis.votes.today > 0 ? Math.round(kpis.votes.successToday / kpis.votes.today * 100) : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
      {/* KPI Row 1: Users */}
      <div>
        <p style={{ ...lbl, margin: "0 0 0.5rem" }}>Users</p>
        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
          <KpiCard label="Total Users" value={kpis.users.total} color={C.info} />
          <KpiCard label="Active 24h" value={kpis.users.active24h} color={C.ok} />
          <KpiCard label="Active 7d" value={kpis.users.active7d} color={C.ok} />
          <KpiCard label="New 24h" value={kpis.users.newUsers24h} trend={userSparkline} color={C.purple} />
          <KpiCard label="New 7d" value={kpis.users.newUsers7d} color={C.purple} />
        </div>
      </div>

      {/* KPI Row 2: Votes */}
      <div>
        <p style={{ ...lbl, margin: "0 0 0.5rem" }}>Votes Today</p>
        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
          <KpiCard label="Attempts" value={kpis.votes.today} trend={voteSparkline} color={C.info} />
          <KpiCard label="Success" value={kpis.votes.successToday} sub={`${successRate}% rate`} trend={successSparkline} color={C.ok} />
          <KpiCard label="Blocked" value={kpis.votes.blockedToday} color={kpis.votes.blockedToday > 0 ? C.err : C.dim} />
          <KpiCard label="All-Time Votes" value={kpis.votes.totalSuccess} sub={`${kpis.votes.totalBlocked} blocked total`} color={C.info} />
        </div>
      </div>

      {/* KPI Row 3: Content + System */}
      <div>
        <p style={{ ...lbl, margin: "0 0 0.5rem" }}>Content & System</p>
        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
          <KpiCard label="Published Posts" value={kpis.content.published} color={C.ok} />
          <KpiCard label="Open Drafts" value={kpis.content.openDrafts} color={kpis.content.openDrafts > 0 ? C.warn : C.dim} />
          <KpiCard label="Last Fee Post" value={kpis.feePost.lastDate ?? "—"} sub={kpis.feePost.lastStatus} color={kpis.feePost.lastStatus === "failed" ? C.err : C.ok} />
          <KpiCard label="System" value={kpis.system.status.toUpperCase()} color={kpis.system.status === "ok" ? C.ok : C.err} />
        </div>
      </div>

      {/* Charts row */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "0.75rem" }}>
        <div style={card}>
          <BarChart
            data={analytics.votesByDay}
            label="Votes per day (14d)"
            keyFn={d => (d as {day:string}).day}
            valFn={d => (d as {total:number}).total}
            colorFn={d => (d as {total:number}).total > 0 ? C.info + "aa" : C.border}
          />
        </div>
        <div style={card}>
          <BarChart
            data={analytics.votesByDay}
            label="Success vs Blocked"
            keyFn={d => (d as {day:string}).day}
            valFn={d => (d as {success:number}).success}
            colorFn={d => (d as {blocked:number}).blocked > (d as {success:number}).success ? C.err + "aa" : C.ok + "aa"}
          />
        </div>
        <div style={card}>
          <BarChart
            data={analytics.usersByDay}
            label="New users per day"
            keyFn={d => (d as {day:string}).day}
            valFn={d => (d as {new_users:number}).new_users}
            colorFn={() => C.purple + "aa"}
          />
        </div>
      </div>
    </div>
  );
}

function VotesSection({ broadcasts }: { broadcasts: BroadcastEntry[] }) {
  const successCount  = broadcasts.filter(b => b.status === "success").length;
  const blockedCount  = broadcasts.filter(b => b.status === "blocked").length;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
      <div style={{ display: "flex", gap: "0.6rem" }}>
        <div style={{ ...card, flex: 1 }}>
          <p style={{ ...lbl, margin: "0 0 0.1rem" }}>Last {broadcasts.length} broadcasts</p>
          <p style={{ color: C.dim, fontSize: "0.77rem", margin: 0 }}>
            <span style={{ color: C.ok }}>{successCount} success</span> · <span style={{ color: C.err }}>{blockedCount} blocked</span>
          </p>
        </div>
      </div>
      <div style={card}><BroadcastsTable rows={broadcasts} /></div>
    </div>
  );
}

// ── System Metrics Widget ─────────────────────────────────────────────────────

function MiniBar({ pct, color }: { pct: number; color: string }) {
  const capped = Math.min(100, Math.max(0, pct));
  return (
    <div style={{ background: C.border, borderRadius: "3px", height: "5px", overflow: "hidden", marginTop: "3px" }}>
      <div style={{ background: color, width: `${capped}%`, height: "100%", borderRadius: "3px", transition: "width 0.4s" }} />
    </div>
  );
}

function MetricCell({ label, value, sub, color = C.info, bar }: {
  label: string; value: string; sub?: string; color?: string; bar?: number;
}) {
  return (
    <div style={{ minWidth: "90px" }}>
      <div style={{ ...lbl, marginBottom: "2px" }}>{label}</div>
      <div style={{ color, fontWeight: 700, fontSize: "1.1rem", lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ color: C.dim, fontSize: "0.68rem", marginTop: "2px" }}>{sub}</div>}
      {bar !== undefined && <MiniBar pct={bar} color={color} />}
    </div>
  );
}

function fmtDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtAgeShort(iso: string | null): string {
  if (!iso) return "—";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

function SystemMetricsWidget({ token }: { token: string }) {
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [error,   setError]   = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const m = await fetchSystemMetrics(token);
        if (!cancelled) { setMetrics(m); setError(false); }
      } catch { if (!cancelled) setError(true); }
    }
    void load();
    const iv = setInterval(() => { void load(); }, 30_000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [token]);

  if (error) return <div style={{ ...card, color: C.err, fontSize: "0.8rem" }}>System-Metriken nicht verfügbar</div>;
  if (!metrics) return <div style={{ ...card, color: C.dim, fontSize: "0.8rem" }}>Lade Metriken…</div>;

  const { system, scanner, blockchain, data, database } = metrics;
  const cpuColor  = system.cpu.loadPct1 > 80 ? C.err : system.cpu.loadPct1 > 50 ? C.warn : C.ok;
  const ramColor  = system.memory.usedPct > 85 ? C.err : system.memory.usedPct > 65 ? C.warn : C.ok;
  const diskColor = system.disk
    ? (system.disk.usedPct > 90 ? C.err : system.disk.usedPct > 75 ? C.warn : C.ok)
    : C.dim;
  const hitColor  = blockchain.cacheHitRate > 60 ? C.ok : blockchain.cacheHitRate > 30 ? C.warn : C.err;
  const rpcColor  = blockchain.rpcCallsPerMin > 10 ? C.err : blockchain.rpcCallsPerMin > 5 ? C.warn : C.ok;

  // Weekly growth deltas vs. the closest daily snapshot ≥7 days old. Null until
  // the dbMetricsSampler has built up a week of history.
  const wk = database?.weekAgo ?? null;
  // Daily-average growth over the oldest available snapshot — lights up after the
  // second sampled day, long before a full week of history exists.
  const gr = database?.growth ?? null;
  const fmtDelta = (now: number, then: number, unit: string): string => {
    const d = Math.round((now - then) * 10) / 10;
    const sign = d >= 0 ? "+" : "";
    return `${sign}${d.toLocaleString("de-DE")}${unit ? " " + unit : ""} / 7d`;
  };

  return (
    <div style={{ ...card, padding: "0.85rem 1rem" }}>
      <p style={{ ...lbl, margin: "0 0 0.75rem" }}>System Metrics <span style={{ color: C.dim, fontWeight: 400, textTransform: "none", letterSpacing: 0, fontSize: "0.68rem" }}>· aktualisiert alle 30s</span></p>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "1rem 1.5rem" }}>

        {/* Column 1: System */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <div style={{ ...lbl, color: C.info, marginBottom: "0.1rem" }}>System</div>
          <MetricCell
            label={`CPU (${system.cpu.cpuCount} core${system.cpu.cpuCount > 1 ? "s" : ""})`}
            value={`${system.cpu.loadPct1}%`}
            sub={`load ${system.cpu.loadAvg1} / ${system.cpu.loadAvg5} / ${system.cpu.loadAvg15}`}
            color={cpuColor}
            bar={system.cpu.loadPct1}
          />
          <MetricCell
            label="RAM"
            value={`${system.memory.usedPct}%`}
            sub={`${system.memory.rssMb} MB RSS · ${system.memory.freeMb} MB frei`}
            color={ramColor}
            bar={system.memory.usedPct}
          />
          <MetricCell
            label="Disk"
            value={system.disk ? `${system.disk.usedPct}%` : "n/a"}
            sub={system.disk
              ? `${system.disk.usedGb} / ${system.disk.totalGb} GB · ${system.disk.freeGb} GB frei`
              : "nicht verfügbar"}
            color={diskColor}
            bar={system.disk ? system.disk.usedPct : undefined}
          />
          <MetricCell
            label="Uptime"
            value={fmtUptime(system.uptimeSeconds)}
            color={C.dim}
          />
        </div>

        {/* Column 2: Scanner */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <div style={{ ...lbl, color: C.purple, marginBottom: "0.1rem" }}>Scanner</div>
          <MetricCell
            label="Post Scanner"
            value={fmtDuration(scanner.postScanner.lastRunDurationMs)}
            sub={`${scanner.postScanner.lastAuthorCount ?? "—"} authors · ${fmtAgeShort(scanner.postScanner.lastRunAt)}`}
            color={C.purple}
          />
          <MetricCell
            label="Shadow Scanner"
            value={fmtDuration(scanner.shadowScanner.lastRunDurationMs)}
            sub={`${scanner.shadowScanner.lastUserCount ?? "—"} users · ${fmtAgeShort(scanner.shadowScanner.lastRunAt)}`}
            color={C.purple}
          />
          <MetricCell
            label="Opportunity Scanner"
            value={fmtDuration(scanner.opportunityScanner.lastRunDurationMs)}
            sub={`${scanner.opportunityScanner.lastScanned ?? "—"} geprüft · ${fmtAgeShort(scanner.opportunityScanner.lastRunAt)}`}
            color={C.purple}
          />
        </div>

        {/* Column 3: Blockchain / Cache */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <div style={{ ...lbl, color: C.warn, marginBottom: "0.1rem" }}>Blockchain</div>
          <MetricCell
            label="RPC Calls/min"
            value={`${blockchain.rpcCallsPerMin}`}
            sub={`${blockchain.cacheMisses} misses total`}
            color={rpcColor}
          />
          <MetricCell
            label="Cache Hit Rate"
            value={`${blockchain.cacheHitRate}%`}
            sub={`${blockchain.cacheHits} hits`}
            color={hitColor}
            bar={blockchain.cacheHitRate}
          />
          <MetricCell
            label="Cache Miss Rate"
            value={`${blockchain.cacheMissRate}%`}
            sub={`∅ ${blockchain.avgCacheAgeMs}ms Alter`}
            color={blockchain.cacheMissRate > 70 ? C.err : C.dim}
          />
        </div>

        {/* Column 4: Data */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <div style={{ ...lbl, color: C.ok, marginBottom: "0.1rem" }}>Daten</div>
          <MetricCell label="Authors" value={String(data.authorCount)} color={C.ok}
            sub={wk ? fmtDelta(data.authorCount, wk.authorCount, "") : undefined} />
          <MetricCell label="Posts (DB)" value={String(data.postCount)} color={C.ok}
            sub={wk ? fmtDelta(data.postCount, wk.postCount, "") : undefined} />
          <MetricCell label="Eligible Posts" value={String(data.eligibleCount)} color={C.ok} />
          <MetricCell label="Would Votes (24h)" value={String(data.wouldVoteToday)} color={C.info} />
        </div>

        {/* Column 5: Database */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <div style={{ ...lbl, color: C.purple, marginBottom: "0.1rem" }}>Datenbank</div>
          <MetricCell
            label="SQLite Größe"
            value={database ? `${database.sizeMb} MB` : "n/a"}
            sub={database
              ? (wk ? fmtDelta(database.sizeMb, wk.sizeMb, "MB")
                 : gr ? `Ø ${gr.sizeMbPerDay >= 0 ? "+" : ""}${gr.sizeMbPerDay} MB/Tag`
                 : "inkl. WAL/SHM · Wachstum ab morgen")
              : "nicht verfügbar"}
            color={C.purple}
          />
          <MetricCell
            label="Tabellen"
            value={database ? String(database.tableCount) : "n/a"}
            color={C.purple}
          />
          <MetricCell
            label="Zeilen gesamt"
            value={database ? database.totalRows.toLocaleString("de-DE") : "n/a"}
            sub={database
              ? (wk ? fmtDelta(database.totalRows, wk.totalRows, "")
                 : gr ? `Ø ${gr.rowsPerDay >= 0 ? "+" : ""}${gr.rowsPerDay.toLocaleString("de-DE")}/Tag`
                 : undefined)
              : undefined}
            color={C.purple}
          />
        </div>

      </div>

      {/* Weekly growth trend — is the data basis growing healthily? */}
      {database && wk && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center", marginTop: "0.85rem", paddingTop: "0.7rem", borderTop: `1px solid ${C.border}` }}>
          <span style={{ ...lbl, marginRight: "0.2rem" }}>Diese Woche</span>
          <span style={tagStyle(C.ok)}>{fmtDelta(data.postCount, wk.postCount, "Posts")}</span>
          <span style={tagStyle(C.ok)}>{fmtDelta(data.authorCount, wk.authorCount, "Autoren")}</span>
          <span style={tagStyle(C.info)}>{fmtDelta(database.totalRows, wk.totalRows, "Rows")}</span>
          <span style={tagStyle(C.purple)}>{fmtDelta(database.sizeMb, wk.sizeMb, "MB SQLite")}</span>
        </div>
      )}

      {/* Daily-average growth — appears after the second sampled day, before a full week. */}
      {database && gr && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center", marginTop: "0.6rem" }}>
          <span style={{ ...lbl, marginRight: "0.2rem" }}>Ø Wachstum/Tag <span style={{ color: C.dim, fontWeight: 400 }}>(seit {gr.spanDays}d)</span></span>
          <span style={tagStyle(C.ok)}>{`${gr.postsPerDay >= 0 ? "+" : ""}${gr.postsPerDay}/Tag Posts`}</span>
          <span style={tagStyle(C.ok)}>{`${gr.authorsPerDay >= 0 ? "+" : ""}${gr.authorsPerDay}/Tag Autoren`}</span>
          <span style={tagStyle(C.info)}>{`${gr.rowsPerDay >= 0 ? "+" : ""}${gr.rowsPerDay.toLocaleString("de-DE")}/Tag Rows`}</span>
          <span style={tagStyle(C.purple)}>{`${gr.sizeMbPerDay >= 0 ? "+" : ""}${gr.sizeMbPerDay}/Tag MB`}</span>
        </div>
      )}
    </div>
  );
}

function SystemSection({ d, session }: { d: AdminCockpit; session: AuthSession }) {
  const { health, feePostLog } = d;
  const [triggering, setTriggering]     = useState(false);
  const [triggerMsg, setTriggerMsg]     = useState<string | null>(null);
  const [retroDate, setRetroDate]       = useState("");   // YYYY-MM-DD for retroactive publish

  async function doTrigger(dateStr?: string, forceUpdate?: boolean) {
    setTriggering(true); setTriggerMsg(null);
    try {
      const r = await triggerFeePost(session.token, dateStr, forceUpdate);
      setTriggerMsg(forceUpdate
        ? `✓ Updated: @votebroker/${r.permlink} (title fixed)`
        : r.alreadyExisted
          ? `✓ Already exists: @votebroker/${r.permlink}`
          : `✓ Published: @votebroker/${r.permlink}${dateStr ? ` (retroactive ${dateStr})` : ""}`);
      if (dateStr) setRetroDate("");
    } catch (e) { setTriggerMsg(`✗ ${e instanceof Error ? e.message : "failed"}`); }
    finally { setTriggering(false); }
  }

  const fp = (health as AdminCockpit["health"]).feePost;
  const steemNode = (health as AdminCockpit["health"]).steemNode;
  const hasWif = (health as AdminCockpit["health"]).hasWif;
  const nodeUrl = (health as AdminCockpit["health"]).nodeUrl;
  const nextRunUtc = fp ? new Date(fp.nextRunAt) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
      {/* Resource metrics */}
      <SystemMetricsWidget token={session.token} />

      {/* Health checks */}
      <div style={card}>
        <p style={{ ...lbl, margin: "0 0 0.6rem" }}>System Health</p>
        <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
          <HealthCard label="API Server" status="ok" detail={`up ${fmtUptime(health.api.uptimeSeconds)} · ${health.api.memoryMb}MB RSS · ${health.api.nodeVersion}`} />
          <HealthCard label="SQLite DB" status={health.database.pingMs < 50 ? "ok" : "warn"} detail={`${health.database.pingMs}ms ping · ${health.database.activeSessions} active sessions`} />
          <HealthCard label="Posting WIF" status={hasWif ? "ok" : "err"} detail={hasWif ? "Configured — server-side voting enabled" : "MISSING — server-side voting disabled"} />
          <HealthCard label="Steem Node" status={steemNode?.status === "ok" ? "ok" : steemNode?.status === "slow" ? "warn" : "err"} detail={steemNode ? `${nodeUrl} · ${steemNode.pingMs < 0 ? "unreachable" : steemNode.pingMs + "ms"}${steemNode.block ? ` · block #${steemNode.block}` : ""}` : "not checked"} />
          <HealthCard label="Fee Scheduler" status="ok" detail={`Runs daily at 01:00 UTC${nextRunUtc ? ` · next: ${nextRunUtc.toLocaleString("en-GB",{timeZone:"UTC",month:"short",day:"2-digit",hour:"2-digit",minute:"2-digit"})}` : ""}`} />
          <HealthCard label="Authority Cache" status="info" detail={`${health.database.authorityCacheEntries} entries cached`} />
          {health.warnings.map(w => <HealthCard key={w} label="Warning" status="warn" detail={w} />)}
        </div>
      </div>

      {/* Fee Post Scheduler */}
      <div style={card}>
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.5rem" }}>
            <div>
              <p style={{ ...lbl, margin: "0 0 0.15rem" }}>Daily Fee Settlement Post</p>
              <p style={{ color: C.dim, fontSize: "0.71rem", margin: 0 }}>
                Automated at 01:00 UTC · generates <code style={{ fontSize: "0.69rem" }}>daily-fees-YYYY-MM-DD</code> · title: "VoteBroker Fee Settlement — …"
              </p>
            </div>
            <div style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}>
              {triggerMsg && <span style={{ color: triggerMsg.startsWith("✓") ? C.ok : C.err, fontSize: "0.77rem", maxWidth: "280px" }}>{triggerMsg}</span>}
              <button style={btnStyle(C.info)} type="button" disabled={triggering} onClick={() => void doTrigger()}>
                {triggering ? "Running…" : "Run today"}
              </button>
              <button style={{ ...btnStyle(C.warn), fontSize: "0.72rem" }} type="button" disabled={triggering} onClick={() => void doTrigger(undefined, true)} title="Re-broadcasts today's post with the correct title (VoteBroker Fee Settlement)">
                Fix title
              </button>
            </div>
          </div>
          {/* Retroactive publish row */}
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", paddingTop: "0.4rem", borderTop: `1px solid ${C.border}` }}>
            <span style={{ color: C.dim, fontSize: "0.71rem", whiteSpace: "nowrap" as const }}>Retroactive publish:</span>
            <input
              type="date"
              value={retroDate}
              onChange={e => setRetroDate(e.target.value)}
              max={todayString()}
              style={{ background: C.bg2, border: `1px solid ${C.border}`, borderRadius: "4px", color: C.text, fontSize: "0.75rem", padding: "0.2rem 0.4rem" }}
            />
            <button
              type="button"
              disabled={!retroDate || triggering}
              onClick={() => void doTrigger(retroDate)}
              style={{ ...btnStyle(C.warn), opacity: retroDate ? 1 : 0.4 }}
            >
              Publish for {retroDate || "…"}
            </button>
            <button
              type="button"
              disabled={!retroDate || triggering}
              onClick={() => void doTrigger(retroDate, true)}
              style={{ ...btnStyle(C.err), opacity: retroDate ? 1 : 0.4, fontSize: "0.72rem" }}
              title="Re-broadcasts the post for the selected date with the correct title"
            >
              Fix title for {retroDate || "…"}
            </button>
            <span style={{ color: C.dim, fontSize: "0.68rem" }}>Use this if the scheduler missed a day or published with wrong title</span>
          </div>
        </div>
        <FeePostLogTable rows={feePostLog} />
      </div>
    </div>
  );
}

// ── Authenticated image — fetches with session header, renders as blob URL ─────
function AuthenticatedImage({ url, token, alt, style, onClick }: {
  url: string; token: string; alt?: string;
  style?: React.CSSProperties; onClick?: () => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error,   setError]   = useState(false);
  const blobRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setBlobUrl(null); setError(false);
    fetch(url, { headers: { session: token } })
      .then(r => { if (!r.ok) throw new Error(`${r.status}`); return r.blob(); })
      .then(blob => {
        if (cancelled) return;
        const obj = URL.createObjectURL(blob);
        blobRef.current = obj;
        setBlobUrl(obj);
      })
      .catch(() => { if (!cancelled) setError(true); });

    return () => {
      cancelled = true;
      if (blobRef.current) { URL.revokeObjectURL(blobRef.current); blobRef.current = null; }
    };
  }, [url, token]);

  if (error) {
    // Neutral placeholder — not a red error block. Shows filename for easy debugging.
    const filename = url.split("/").pop() ?? url;
    return (
      <div style={{ ...style, background: "#f8f9fa", border: "1px dashed #ced4da", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "0.25rem", padding: "0.5rem" }}>
        <span style={{ fontSize: "1.2rem" }}>🖼</span>
        <span style={{ fontSize: "0.68rem", color: "#6c757d", textAlign: "center" }}>Bild nicht verfügbar</span>
        <span style={{ fontSize: "0.6rem", color: "#adb5bd", textAlign: "center", wordBreak: "break-all" }}>{filename}</span>
      </div>
    );
  }
  if (!blobUrl) return <div style={{ ...style, background:"#f0f4f8", display:"flex", alignItems:"center", justifyContent:"center", fontSize:"0.7rem", color:"#aaa" }}>Lädt…</div>;
  return <img src={blobUrl} alt={alt ?? ""} style={style} onClick={onClick} />;
}

// ── Content section (reuses existing ContentSection logic) ────────────────────
function ContentSection({ session, queueItems }: { session: AuthSession; queueItems: ContentQueueItem[] }) {
  const [data, setData]       = useState<ContentListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ content: string; meta: Record<string, string> } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving]   = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState("");
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<PublishResult | null>(null);
  const [screenshots, setScreenshots] = useState<ScreenshotFile[]>([]);
  const [showScreenshots, setShowScreenshots] = useState(false);
  const [promoLocale, setPromoLocale] = useState<PromoLocale>("en");
  const [promoStatus, setPromoStatus] = useState<string | null>(null);
  const [promoSnapSkipped, setPromoSnapSkipped] = useState<string | null>(null); // locale when snap was skipped

  const { getContentDrafts: gcd, getContentPreview: gcp, updateDraftStatus: uds, editDraftContent: edc, publishDraft: pd } = { getContentDrafts, getContentPreview, updateDraftStatus: updateDraftStatus, editDraftContent, publishDraft };

  async function load() { setLoading(true); try { setData(await gcd(session.token)); } finally { setLoading(false); } }

  useEffect(() => {
    void load();
    // Auto-refresh when window regains focus (user returns to tab)
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Today's date string YYYY-MM-DD (UTC)
  const todayStr = todayString();
  const todayDevlog  = data?.drafts.find(d => d.dateStr === todayStr && d.type === "devlog-post");
  const hasTodayDraft = !!todayDevlog;

  async function loadScreenshots() {
    const res = await listScreenshots(session.token);
    setScreenshots(res.files);
    return res;
  }

  async function doInjectScreenshots() {
    if (!selected) return;
    setSaving(true);
    setActionMsg("⏳ Binde Screenshots ein…");
    try {
      const res = await injectScreenshots(session.token, selected);
      if (res.replaced === 0) {
        setActionMsg(`ℹ ${res.hint ?? "Keine Platzhalter gefunden"}`);
      } else {
        setActionMsg(`✓ ${res.replaced} Screenshot-Platzhalter ersetzt`);
        await openPreview(selected);   // Vorschau neu laden
      }
    } catch (e) {
      setActionMsg(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
    } finally { setSaving(false); }
  }

  async function doPromoGenerate() {
    setSaving(true);
    setPromoStatus(`⏳ Scanne Blockchain für ${PROMO_LOCALES.find(l => l.code === promoLocale)?.nativeName ?? promoLocale}…`);
    setPromoSnapSkipped(null);
    setActionMsg(null);
    try {
      const result = await generatePromoPost(session.token, promoLocale);
      if (result.screenshotSnap) {
        setPromoStatus(`✓ Draft erstellt: ${result.filename} · Screenshots: ${result.screenshotSnap}`);
        setPromoSnapSkipped(null);
      } else {
        setPromoStatus(`✓ Draft erstellt: ${result.filename}`);
        setPromoSnapSkipped(result.analysis.locale);
      }
      await load();
      setSelected(result.filename);
      await openPreview(result.filename);
    } catch (e) {
      setPromoStatus(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
    } finally { setSaving(false); }
  }

  async function doGenerate(force: boolean, withScreenshots: boolean) {
    setSaving(true);
    setActionMsg(withScreenshots ? "⏳ Generiere Inhalt…" : "⏳ Generiere…");
    try {
      const dateStr = selected
        ? (data?.drafts.find(d => d.filename === selected)?.dateStr ?? undefined)
        : undefined;
      const result = await generateDevlogContent(session.token, { date: dateStr, force });
      setActionMsg(`✓ ${result.status === "updated" ? "Aktualisiert" : result.status === "created" ? "Erstellt" : "Übersprungen"}: ${result.filename}`);
      await load();
      // Refresh preview if same file was just generated/updated
      if (result.filename && (selected === result.filename || !selected)) {
        setSelected(result.filename);
        await openPreview(result.filename);
      }
      if (withScreenshots) {
        setActionMsg("⏳ Erstelle Screenshots…");
        const cap = await captureScreenshots(session.token);
        if (cap.status === "ok") {
          setActionMsg("⏳ Binde Screenshots ein…");
          if (result.filename) {
            try {
              const inj = await injectScreenshots(session.token, result.filename);
              setActionMsg(`✓ ${inj.replaced} Screenshots eingebunden`);
              await openPreview(result.filename);
            } catch { setActionMsg("✓ Screenshots erstellt · ⚠ Platzhalter-Ersatz fehlgeschlagen"); }
          }
        } else if (cap.status === "unavailable") {
          setActionMsg(`✓ Inhalt generiert · ℹ Screenshots: ${cap.message}`);
        } else {
          setActionMsg(`✓ Inhalt generiert · ✗ Screenshots: ${cap.message}`);
        }
      }
    } catch (e) {
      setActionMsg(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
    } finally { setSaving(false); }
  }

  async function openPreview(fn: string) {
    setSelected(fn); setPreviewLoading(true); setEditMode(false); setActionMsg(null); setPublishResult(null);
    try { const p = await gcp(session.token, fn); setPreview(p); setEditContent(p.content); }
    catch { setPreview(null); } finally { setPreviewLoading(false); }
  }

  async function setStatus(fn: string, status: DraftStatus, opts?: { scheduledFor?: string; failedReason?: string }) {
    setSaving(true);
    try { await uds(session.token, fn, status, opts); setActionMsg(`✓ ${status}`); await load(); }
    catch (e) { setActionMsg(`✗ ${e instanceof Error ? e.message : "error"}`); }
    finally { setSaving(false); }
  }

  async function saveEdit() {
    if (!selected) return; setSaving(true);
    try { await edc(session.token, selected, editContent); setEditMode(false); setActionMsg("✓ Saved"); }
    catch { setActionMsg("✗ Save failed"); } finally { setSaving(false); }
  }

  async function doPublish(fn: string) {
    if (!window.confirm(`Publish "${fn}" as @votebroker on Steem?\n\nValidation + blockchain broadcast will run.`)) return;
    setSaving(true); setActionMsg("⏳ Publishing…"); setPublishResult(null);
    try {
      const r = await pd(session.token, fn);
      setPublishResult(r); setActionMsg(`✓ Published as @${r.author} — TX: ${r.transactionId.slice(0,12)}…`);
      await load();
    } catch (e) {
      if (e instanceof ContentValidationError) setActionMsg(`🚫 Blocked: ${e.violations.join(", ")}`);
      else setActionMsg(`✗ ${e instanceof Error ? e.message : "failed"}`);
      await load();
    } finally { setSaving(false); }
  }

  const [contentView, setContentView] = useState<"queue" | "scheduled" | "archive">("queue");

  const allDrafts = data?.drafts ?? [];
  const drafts = allDrafts.filter(d => !["scheduled","published"].includes(d.status));
  const scheduledDrafts = allDrafts.filter(d => d.status === "scheduled")
    .sort((a, b) => (a.scheduledFor ?? "").localeCompare(b.scheduledFor ?? ""));
  const archivedDrafts = allDrafts.filter(d => d.status === "published")
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  const selectedDraft = allDrafts.find(d => d.filename === selected) ?? null;

  const PLACEHOLDER_MARKER = "Keine Commit-Daten";
  const hasPlaceholder = !!(preview?.content && preview.content.includes(PLACEHOLDER_MARKER));

  const STATUS_COLORS: Record<DraftStatus, string> = {
    draft: C.dim, reviewed: C.info, approved: C.ok, scheduled: C.purple, publishing: C.warn, published: C.ok, failed: C.err
  };

  return (
    <div style={{ display: "grid", gridTemplateColumns: "280px 1fr", gap: "0.75rem", minHeight: "500px" }}>
      {/* Left: list */}
      <div style={card}>
        {/* Pipeline status mini-dashboard */}
        {data && (
          <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.5rem", flexWrap: "wrap" as const }}>
            {([
              { label: "Drafts",     val: data.counts["draft"] ?? 0,     col: C.dim     },
              { label: "Review",     val: (data.counts["reviewed"] ?? 0) + (data.counts["approved"] ?? 0), col: C.info },
              { label: "Geplant",   val: data.counts["scheduled"] ?? 0,  col: C.purple  },
              { label: "Published",  val: data.counts["published"] ?? 0,  col: C.ok      },
            ] as const).map(({ label, val, col }) => (
              <div key={label} style={{ flex: "1 1 0", textAlign: "center", background: col + "11", border: `1px solid ${col}33`, borderRadius: "6px", padding: "0.25rem 0.4rem" }}>
                <div style={{ fontSize: "1rem", fontWeight: 700, color: col, lineHeight: 1 }}>{val}</div>
                <div style={{ fontSize: "0.6rem", color: col, opacity: 0.85, marginTop: "0.1rem" }}>{label}</div>
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
          <p style={{ ...lbl, margin: 0 }}>Content Queue</p>
          <div style={{ display: "flex", gap: "0.3rem" }}>
            <button
              style={{ ...btnStyle(C.info), fontSize: "0.68rem", padding: "0.2rem 0.55rem" }}
              type="button" disabled={saving}
              onClick={() => void doGenerate(false, false)}
              title="Generiert heutigen Devlog-Draft"
            >+ Devlog</button>
            <button
              style={{ ...btnStyle(C.purple), fontSize: "0.68rem", padding: "0.2rem 0.55rem" }}
              type="button" disabled={saving}
              onClick={() => {
                const el = document.getElementById("promo-section");
                el?.scrollIntoView({ behavior: "smooth" });
              }}
              title="Neuen Promo-Post generieren"
            >🌍 Promo</button>
          </div>
        </div>

        {/* View switcher */}
        <div style={{ display: "flex", gap: "0.25rem", marginBottom: "0.5rem" }}>
          {(["queue","scheduled","archive"] as const).map(v => {
            const labels = { queue: `Queue (${drafts.length})`, scheduled: `Geplant (${scheduledDrafts.length})`, archive: `Archiv (${archivedDrafts.length})` };
            return (
              <button key={v} type="button"
                onClick={() => setContentView(v)}
                style={{ flex: 1, fontSize: "0.67rem", fontWeight: contentView === v ? 700 : 400,
                  padding: "0.25rem 0", borderRadius: "4px", cursor: "pointer", border: "none",
                  background: contentView === v ? C.info + "22" : "transparent",
                  color: contentView === v ? C.info : C.dim,
                  borderBottom: `2px solid ${contentView === v ? C.info : "transparent"}`,
                }}>
                {labels[v]}
              </button>
            );
          })}
        </div>

        {/* ── Scheduled view ── */}
        {contentView === "scheduled" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
            {scheduledDrafts.length === 0 ? (
              <p style={{ color: C.dim, fontSize: "0.8rem" }}>Keine geplanten Posts.</p>
            ) : scheduledDrafts.map(d => {
              const when = d.scheduledFor ? new Date(d.scheduledFor) : null;
              const now = Date.now();
              const diffMs = when ? when.getTime() - now : 0;
              const diffH  = Math.round(diffMs / 3_600_000);
              const diffD  = Math.round(diffMs / 86_400_000);
              const countdown = diffMs <= 0 ? "Jetzt fällig" : diffH < 24 ? `in ${diffH}h` : `in ${diffD}d`;
              const countCol  = diffMs <= 0 ? C.err : diffH < 24 ? C.warn : C.ok;
              return (
                <div key={d.filename} onClick={() => void openPreview(d.filename)}
                  style={{ padding: "0.5rem 0.6rem", borderRadius: "5px", cursor: "pointer",
                    background: selected === d.filename ? C.purple + "22" : C.bg1,
                    border: `1px solid ${selected === d.filename ? C.purple : C.border}` }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                    <span style={{ fontSize: "0.75rem", fontWeight: 600, color: C.text, flex: 1, marginRight: "0.5rem" }}>
                      {d.title ?? d.filename}
                    </span>
                    <span style={{ fontSize: "0.7rem", fontWeight: 700, color: countCol, whiteSpace: "nowrap" }}>
                      {countdown}
                    </span>
                  </div>
                  {when && <div style={{ fontSize: "0.68rem", color: C.dim, marginTop: "0.15rem" }}>
                    {when.toLocaleString("de", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })} UTC
                  </div>}
                </div>
              );
            })}
          </div>
        )}

        {/* ── Archive view ── */}
        {contentView === "archive" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
            {archivedDrafts.length === 0 ? (
              <p style={{ color: C.dim, fontSize: "0.8rem" }}>Noch keine veröffentlichten Posts.</p>
            ) : archivedDrafts.map(d => (
              <div key={d.filename} onClick={() => void openPreview(d.filename)}
                style={{ padding: "0.5rem 0.6rem", borderRadius: "5px", cursor: "pointer",
                  background: selected === d.filename ? C.ok + "22" : C.bg1,
                  border: `1px solid ${selected === d.filename ? C.ok : C.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                  <span style={{ fontSize: "0.75rem", fontWeight: 600, color: C.text, flex: 1 }}>
                    {d.title ?? d.filename}
                  </span>
                  <span style={{ fontSize: "0.67rem", color: C.ok, marginLeft: "0.5rem", whiteSpace: "nowrap" }}>✓</span>
                </div>
                <div style={{ display: "flex", gap: "0.75rem", marginTop: "0.15rem" }}>
                  <span style={{ fontSize: "0.68rem", color: C.dim }}>
                    {d.publishedAt ? new Date(d.publishedAt).toLocaleDateString("de") : d.dateStr}
                  </span>
                  {d.publishedPermlink && (
                    <a href={`https://steemit.com/votebroker/@votebroker/${d.publishedPermlink}`}
                      target="_blank" rel="noreferrer"
                      onClick={e => e.stopPropagation()}
                      style={{ fontSize: "0.68rem", color: C.info }}>
                      → Steemit
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* ── Queue view (existing content) ── */}
        {contentView === "queue" && <>

        {/* Promo Post Generator */}
        <div id="promo-section" style={{
          background: C.purple + "08", border: `1px solid ${C.purple}30`,
          borderRadius: "8px", padding: "0.6rem 0.75rem", marginBottom: "0.5rem",
        }}>
          <p style={{ color: C.purple, fontSize: "0.72rem", fontWeight: 700, margin: "0 0 0.4rem", textTransform: "uppercase" as const }}>
            🌍 Internationaler Promo Post
          </p>
          <select
            value={promoLocale}
            onChange={e => setPromoLocale(e.target.value as PromoLocale)}
            disabled={saving}
            style={{ width: "100%", fontSize: "0.75rem", padding: "0.25rem 0.4rem", marginBottom: "0.35rem",
              background: "#fff", border: `1px solid ${C.border}`, borderRadius: "5px", color: C.text }}
          >
            {PROMO_LOCALES.map(l => (
              <option key={l.code} value={l.code}>{l.label} — {l.nativeName}</option>
            ))}
          </select>
          <button
            style={{ ...btnStyle(C.purple), fontSize: "0.72rem", width: "100%", fontWeight: 700 }}
            type="button" disabled={saving}
            onClick={() => void doPromoGenerate()}
          >
            {saving ? "⏳ Analysiere…" : "Promo Draft generieren"}
          </button>
          {promoStatus && (
            <p style={{ fontSize: "0.68rem", color: promoStatus.startsWith("✓") ? C.ok : promoStatus.startsWith("✗") ? C.err : C.warn, margin: "0.3rem 0 0" }}>
              {promoStatus}
            </p>
          )}
          {promoSnapSkipped && (
            <div style={{ marginTop: "0.4rem", padding: "0.35rem 0.5rem", background: C.warn + "12", border: `1px solid ${C.warn}40`, borderRadius: "5px" }}>
              <p style={{ fontSize: "0.67rem", color: C.warn, fontWeight: 600, margin: "0 0 0.2rem" }}>
                Screenshots übersprungen
              </p>
              <p style={{ fontSize: "0.63rem", color: C.dim, margin: "0 0 0.2rem" }}>
                Playwright läuft nicht im API-Container. Manuell vom Host:
              </p>
              <code style={{ display: "block", fontSize: "0.6rem", background: "#f4f4f4", padding: "0.25rem 0.4rem", borderRadius: "3px", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "#333" }}>
                {`SESSION_TOKEN=<token> PROMO_LOCALE=${promoSnapSkipped} \\\n  VOTEBROKER_SCREENSHOTS_DIR=/var/lib/docker/volumes/votebroker_data/_data/screenshots \\\n  python3 tools/showcase/capture.py`}
              </code>
            </div>
          )}
        </div>

        {/* Banner: today's devlog missing */}
        {!loading && !hasTodayDraft && (
          <div style={{
            background: C.warn + "18", border: `1px solid ${C.warn}55`,
            borderRadius: "6px", padding: "0.5rem 0.65rem", marginBottom: "0.5rem",
          }}>
            <p style={{ color: C.warn, fontSize: "0.75rem", fontWeight: 700, margin: "0 0 0.3rem" }}>
              📋 Heutiger Devlog fehlt
            </p>
            <button
              style={{ ...btnStyle(C.warn), fontSize: "0.7rem", width: "100%" }}
              type="button" disabled={saving}
              onClick={() => void doGenerate(false, false)}
            >
              Jetzt generieren
            </button>
          </div>
        )}

        {loading ? <p style={{ color: C.dim }}>Loading…</p> : drafts.length === 0 ? (
          <div>
            <p style={{ color: C.dim, fontSize: "0.8rem", marginBottom: "0.6rem" }}>Keine Drafts vorhanden.</p>
            <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <button style={btnStyle(C.info)} type="button" disabled={saving} onClick={() => void doGenerate(false, false)}>Devlog generieren</button>
              <button style={{ ...btnStyle(C.info), opacity: 0.8 }} type="button" disabled={saving} onClick={() => void doGenerate(false, true)}>Devlog + Screenshots</button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
            {drafts.map(draft => {
              const isToday = draft.dateStr === todayStr;
              return (
                <div key={draft.filename} onClick={() => void openPreview(draft.filename)}
                  style={{
                    padding: "0.5rem 0.6rem", borderRadius: "5px", cursor: "pointer",
                    background: selected === draft.filename ? C.info + "22"
                      : isToday ? C.ok + "11" : "transparent",
                    border: `1px solid ${selected === draft.filename ? C.info
                      : isToday ? C.ok + "55" : C.border}`,
                    transition: "all 0.1s",
                  }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.15rem" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.3rem" }}>
                      {isToday && <span style={{ color: C.ok, fontSize: "0.62rem", fontWeight: 700 }}>HEUTE</span>}
                      <span style={{ color: C.text, fontSize: "0.78rem", fontWeight: 500 }}>{draft.type}</span>
                    </div>
                    <span style={tagStyle(STATUS_COLORS[draft.status])}>{draft.status}</span>
                  </div>
                  <p style={{ color: C.dim, fontSize: "0.7rem", margin: 0 }}>{draft.dateStr} · {draft.wordCount ?? 0}w</p>
                  {draft.scheduledFor && <p style={{ color: C.purple, fontSize: "0.68rem", margin: "0.1rem 0 0" }}>📅 {new Date(draft.scheduledFor).toLocaleDateString("en-GB")}</p>}
                  {draft.publishTxId && <p style={{ color: C.ok, fontSize: "0.68rem", margin: "0.1rem 0 0" }}>✓ TX: {draft.publishTxId.slice(0,10)}…</p>}
                </div>
              );
            })}
          </div>
        )}

        </> /* end queue view */}
      </div>

      {/* Right: preview/edit */}
      <div style={{ ...card, display: "flex", flexDirection: "column", minHeight: "500px" }}>
        {!selected ? (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <p style={{ color: C.border }}>Select a draft to preview or publish</p>
          </div>
        ) : previewLoading ? (
          <p style={{ color: C.dim }}>Loading…</p>
        ) : (
          <>
            {/* Toolbar */}
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", marginBottom: "0.6rem", borderBottom: `1px solid ${C.border}`, paddingBottom: "0.6rem" }}>
              <span style={{ color: C.text, fontWeight: 600, flex: 1 }}>{selectedDraft?.type}</span>
              {selectedDraft && <span style={tagStyle(STATUS_COLORS[selectedDraft.status])}>{selectedDraft.status}</span>}
              {editMode ? (
                <>
                  <button style={btnStyle(C.ok)} type="button" disabled={saving} onClick={saveEdit}>{saving ? "…" : "Save"}</button>
                  <button style={btnStyle(C.err)} type="button" onClick={() => { setEditMode(false); setEditContent(preview?.content ?? ""); }}>Cancel</button>
                </>
              ) : (
                <>
                  {/* Generate / Regenerate — only for devlog/product types in draft/failed state */}
                  {(selectedDraft?.status === "draft" || selectedDraft?.status === "failed") && (
                    <>
                      {(selectedDraft?.wordCount ?? 0) < 30
                        ? (
                          // Empty draft — prominent Generate buttons
                          <>
                            <button style={{ ...btnStyle(C.ok), fontWeight: 700 }} type="button" disabled={saving} onClick={() => void doGenerate(false, false)} title="Inhalt aus git-Commits und Community-Aktivität generieren">Generieren</button>
                            <button style={{ ...btnStyle(C.ok), opacity: 0.8 }} type="button" disabled={saving} onClick={() => void doGenerate(false, true)} title="Generieren + Screenshots aufnehmen">+ Screenshots</button>
                          </>
                        ) : (
                          // Draft has content — Regenerate buttons (destructive, secondary)
                          <>
                            <button style={{ ...btnStyle(C.warn), fontSize: "0.73rem" }} type="button" disabled={saving} onClick={() => void doGenerate(true, false)} title="Inhalt neu generieren (vorherigen überschreiben)">Neu generieren</button>
                            <button style={{ ...btnStyle(C.warn), fontSize: "0.73rem", opacity: 0.85 }} type="button" disabled={saving} onClick={() => void doGenerate(true, true)} title="Neu generieren + Screenshots">+ Screenshots</button>
                          </>
                        )
                      }
                    </>
                  )}
                  <button
                    style={{ ...btnStyle(C.purple), fontSize: "0.73rem" }}
                    type="button" disabled={saving}
                    onClick={() => { void loadScreenshots().then(() => setShowScreenshots(s => !s)); }}
                    title="Screenshots einbinden / anzeigen"
                  >📸 Screenshots</button>
                  {preview?.content?.includes("PLACEHOLDER_") && (
                    <button
                      style={{ ...btnStyle(C.ok), fontSize: "0.73rem", fontWeight: 700 }}
                      type="button" disabled={saving}
                      onClick={() => void doInjectScreenshots()}
                      title="Platzhalter im Draft durch Screenshot-URLs ersetzen"
                    >⬇ Einbetten</button>
                  )}
                  {/* URLs reparieren — immer sichtbar, nicht nur wenn interne URLs erkannt */}
                  <button
                    style={{ ...btnStyle(C.warn), fontSize: "0.73rem" }}
                    type="button" disabled={saving}
                    onClick={async () => {
                      if (!selected) return;
                      setSaving(true);
                      setActionMsg("⏳ Repariere Screenshot-URLs…");
                      try {
                        const r = await fixScreenshotUrls(session.token, selected);
                        setActionMsg(r.hint);
                        if (r.changed) await openPreview(selected);
                      } catch (e) {
                        setActionMsg(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
                      } finally { setSaving(false); }
                    }}
                    title="Interne /api/admin/screenshots/ → öffentliche /api/screenshots/ URLs"
                  >🔧 URLs fix</button>

                  <button style={btnStyle(C.info)} type="button" onClick={() => setEditMode(true)}>Bearbeiten</button>
                  {selectedDraft?.status === "draft" && (
                    <button
                      style={{ ...btnStyle(C.info), opacity: hasPlaceholder ? 0.45 : 1 }}
                      type="button"
                      disabled={saving || hasPlaceholder}
                      title={hasPlaceholder ? "Draft enthält ungefüllte Commit-Daten — bitte Inhalt zuerst manuell ergänzen oder neu generieren" : undefined}
                      onClick={() => void setStatus(selected, "reviewed")}
                    >Review ✓</button>
                  )}
                  {selectedDraft?.status === "reviewed" && <button style={btnStyle(C.ok)} type="button" disabled={saving} onClick={() => void setStatus(selected, "approved")}>Freigeben</button>}
                  {selectedDraft?.status === "approved" && <button style={btnStyle(C.purple)} type="button" disabled={saving} onClick={() => void setStatus(selected, "scheduled")}>Einplanen →</button>}
                  {selectedDraft?.status === "scheduled" && <button style={{ ...btnStyle(C.ok), fontWeight: 700 }} type="button" disabled={saving} onClick={() => void doPublish(selected)}>🚀 Publizieren</button>}

                  {/* Neu publizieren für bereits veröffentlichte Posts (aktualisiert Steemit-Post) */}
                  {selectedDraft?.status === "published" && selectedDraft?.publishedPermlink && (
                    <button
                      style={{ ...btnStyle(C.ok), fontWeight: 700, fontSize: "0.73rem" }}
                      type="button" disabled={saving}
                      title="Aktualisiert den Steemit-Post mit dem korrigierten Inhalt (gleicher Permlink)"
                      onClick={async () => {
                        if (!window.confirm(
                          `"${selectedDraft.publishedPermlink}" auf Steemit aktualisieren?\n\nDer veröffentlichte Post wird mit dem aktuellen Draft-Inhalt überschrieben.`
                        )) return;
                        setSaving(true);
                        setActionMsg("⏳ Bereite Neu-Veröffentlichung vor…");
                        try {
                          // Reset to scheduled so publish endpoint accepts it
                          await uds(session.token, selected, "scheduled");
                          setActionMsg("⏳ Veröffentliche auf Steem…");
                          await doPublish(selected);
                        } catch (e) {
                          setActionMsg(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
                          // Restore published status on error
                          await uds(session.token, selected, "published").catch(() => {});
                        } finally { setSaving(false); }
                      }}
                    >🔄 Neu veröffentlichen</button>
                  )}

                  {selectedDraft?.status !== "published" && selectedDraft?.status !== "failed" && (
                    <button style={btnStyle(C.err)} type="button" disabled={saving} onClick={() => void setStatus(selected, "failed", { failedReason: "Manually rejected" })}>Ablehnen</button>
                  )}

                  {selectedDraft && !["published", "scheduled"].includes(selectedDraft.status) && (
                    <button
                      style={{ ...btnStyle(C.err), opacity: 0.7 }}
                      type="button"
                      disabled={saving}
                      onClick={async () => {
                        if (!confirm(`Draft "${selected}" dauerhaft löschen?`)) return;
                        setSaving(true);
                        try {
                          await deleteDraft(session.token, selected);
                          setActionMsg("✓ Gelöscht");
                          setSelected(null);
                          setPreview(null);
                          await load();
                        } catch (e) {
                          setActionMsg(`✗ ${e instanceof Error ? e.message : "Fehler"}`);
                        } finally { setSaving(false); }
                      }}
                    >🗑 Löschen</button>
                  )}
                </>
              )}
            </div>
            {actionMsg && <div style={{ color: actionMsg.startsWith("✓") ? C.ok : actionMsg.startsWith("⏳") ? C.warn : C.err, fontSize: "0.78rem", marginBottom: "0.4rem" }}>{actionMsg}</div>}
            {selectedDraft?.publishTxId && (
              <div style={{ background: C.ok + "11", border: `1px solid ${C.ok}33`, borderRadius: "4px", padding: "0.3rem 0.6rem", marginBottom: "0.4rem", fontSize: "0.75rem" }}>
                <span style={{ color: C.ok }}>✓ On-chain</span>
                <span style={{ color: C.dim, marginLeft: "0.5rem" }}>TX: <code style={{ color: C.ok }}>{selectedDraft.publishTxId.slice(0,16)}…</code></span>
                {selectedDraft.publishedPermlink && <a href={steemitUrl("votebroker", selectedDraft.publishedPermlink)} target="_blank" rel="noreferrer" style={{ color: C.info, marginLeft: "0.5rem" }}>→ Steemit</a>}
              </div>
            )}
            {selectedDraft?.failedReason && <div style={{ color: C.err, fontSize: "0.75rem", marginBottom: "0.4rem" }}>✗ {selectedDraft.failedReason}</div>}
            {showScreenshots && screenshots.length > 0 && (
              <div style={{ marginBottom: "0.6rem", padding: "0.6rem 0.8rem", background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "6px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.4rem" }}>
                  <p style={{ ...lbl, margin: 0 }}>Verfügbare Screenshots ({screenshots.length})</p>
                  <button style={{ ...btnStyle(C.dim), fontSize: "0.68rem" }} type="button" onClick={() => setShowScreenshots(false)}>Schließen</button>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "0.4rem" }}>
                  {screenshots.map(s => (
                    <div key={s.filename} style={{ textAlign: "center" }}>
                      <AuthenticatedImage
                        url={s.url} token={session.token} alt={s.filename}
                        style={{ width: "100%", borderRadius: "4px", border: `1px solid ${C.border}`, cursor: "zoom-in", minHeight: "80px", display: "block" }}
                        onClick={() => {
                          // fetch blob → open in new tab (session auth required)
                          fetch(s.url, { headers: { session: session.token } })
                            .then(r => r.blob())
                            .then(b => window.open(URL.createObjectURL(b), "_blank"));
                        }}
                      />
                      <p style={{ color: C.dim, fontSize: "0.62rem", margin: "0.1rem 0 0" }}>{s.filename} · {s.sizekb} KB</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {showScreenshots && screenshots.length === 0 && (
              <div style={{ marginBottom: "0.6rem", padding: "0.5rem 0.75rem", background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "6px", fontSize: "0.78rem", color: C.dim }}>
                Keine Screenshots vorhanden.
                Führe <code>python3 tools/showcase/capture.py</code> aus oder nutze "+ Screenshots" beim Generieren.
              </div>
            )}
            {hasPlaceholder && !editMode && (
              <div style={{ background: "#fff7ed", border: `1px solid ${C.warn}`, borderRadius: "6px", padding: "0.6rem 0.9rem", marginBottom: "0.5rem", display: "flex", alignItems: "flex-start", gap: "0.5rem" }}>
                <span style={{ fontSize: "1.1rem", lineHeight: 1.3 }}>⚠</span>
                <div>
                  <div style={{ fontWeight: 700, color: C.warn, fontSize: "0.82rem" }}>Draft enthält ungefüllte Commit-Daten</div>
                  <div style={{ color: "#92400e", fontSize: "0.78rem", marginTop: "0.2rem" }}>
                    Der Abschnitt „Was wurde umgesetzt" ist leer. Bitte Inhalt manuell ergänzen oder den Draft neu generieren — Review ist bis dahin gesperrt.
                  </div>
                </div>
              </div>
            )}
            {editMode ? (
              <textarea value={editContent} onChange={e => setEditContent(e.target.value)}
                style={{ flex: 1, background: "#1e2733", border: `1px solid ${C.border}`, borderRadius: "4px", color: "#e2eaf4", fontFamily: "monospace", fontSize: "0.77rem", lineHeight: 1.5, padding: "0.75rem", resize: "none" as const, outline: "none" }} />
            ) : preview?.content && (preview.content.trim().split(/\s+/).length > 20) ? (
              <div style={{ flex: 1, overflow: "auto", maxHeight: "480px" }}>
                {/* Render images inline if content has /api/admin/screenshots/ references */}
                {preview.content.includes("/api/admin/screenshots/") ? (
                  <div style={{ background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "4px", padding: "0.75rem" }}>
                    {preview.content.split("\n").map((line, i) => {
                      const imgMatch = line.match(/!\[([^\]]*)\]\((\/api\/admin\/screenshots\/[^)]+)\)/);
                      if (imgMatch) {
                        return (
                          <div key={i} style={{ margin: "0.5rem 0", textAlign: "center" }}>
                            <AuthenticatedImage
                              url={imgMatch[2]} token={session.token} alt={imgMatch[1]}
                              style={{ maxWidth: "100%", borderRadius: "6px", border: `1px solid ${C.border}`, display: "block", margin: "0 auto", minHeight: "100px" }}
                            />
                            {imgMatch[1] && <p style={{ color: C.dim, fontSize: "0.7rem", margin: "0.2rem 0 0" }}>{imgMatch[1]}</p>}
                          </div>
                        );
                      }
                      return <div key={i} style={{ color: "#2d3a42", fontFamily: "monospace", fontSize: "0.74rem", lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{line || " "}</div>;
                    })}
                  </div>
                ) : (
                  <pre style={{ background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "4px", color: "#2d3a42", fontFamily: "monospace", fontSize: "0.74rem", lineHeight: 1.5, margin: 0, padding: "0.75rem", whiteSpace: "pre-wrap" as const, wordBreak: "break-word" as const }}>
                    {preview.content}
                  </pre>
                )}
              </div>
            ) : (
              <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "0.75rem", padding: "2rem", background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "4px" }}>
                <p style={{ color: C.dim, fontSize: "0.85rem", margin: 0, textAlign: "center" }}>
                  Dieser Draft enthält noch keinen generierten Inhalt.
                </p>
                <p style={{ color: C.dim, fontSize: "0.75rem", margin: 0, textAlign: "center" }}>
                  Der Generator verwendet Änderungen seit dem letzten veröffentlichten Devlog<br />
                  und die aktuelle Community-Aktivität aus audit_events.
                </p>
                <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", justifyContent: "center" }}>
                  <button style={{ ...btnStyle(C.ok), fontWeight: 700 }} type="button" disabled={saving} onClick={() => void doGenerate(false, false)}>
                    Inhalt generieren
                  </button>
                  <button style={{ ...btnStyle(C.ok), opacity: 0.8 }} type="button" disabled={saving} onClick={() => void doGenerate(false, true)}>
                    Mit Screenshots generieren
                  </button>
                </div>
                {actionMsg && <p style={{ color: actionMsg.startsWith("✓") ? C.ok : C.warn, fontSize: "0.78rem", margin: 0 }}>{actionMsg}</p>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ── Research Timeline + Data Readiness panels ─────────────────────────────────

/** Format a duration in hours as a compact "6d 18h" / "18h" / "≈ 6 Std" string. */
function fmtHoursDH(h: number | null): string {
  if (h === null) return "—";
  if (h < 1) return "< 1h";
  const days  = Math.floor(h / 24);
  const hours = Math.round(h % 24);
  if (days === 0) return `${hours}h`;
  return `${days}d ${hours}h`;
}

/** Live ETA for the first resolved v4 ground-truth — replaces the old static "~7 Tage" hint. */
function v4ReadinessHint(v4: ShadowOutcomes["v4"], windowHours: number): string {
  if (!v4 || !v4.firstLoggedAt) {
    return "v4 loggt noch nicht — startet, sobald das Forschungsmodell in Prod Kandidaten scort.";
  }
  const fmtDate = (ms: number) =>
    new Date(ms).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
  const firstMs = new Date(v4.firstLoggedAt).getTime();
  const readyMs = firstMs + windowHours * 3_600_000;
  const etaH = (readyMs - Date.now()) / 3_600_000;
  const pendingTxt = v4.pending > 0 ? ` · ${v4.pending.toLocaleString("de-DE")} Zeilen pending` : "";
  if (etaH > 0) {
    return `v4 loggt seit ${fmtDate(firstMs)}. Erste Ground-Truth in ≈ ${fmtHoursDH(etaH)} (am ${fmtDate(readyMs)})${pendingTxt}.`;
  }
  return `v4 loggt seit ${fmtDate(firstMs)}. Resolution-Fenster erreicht — erste v4-Zeilen erscheinen beim nächsten Resolver-Lauf (täglich 06:00 UTC)${pendingTxt}.`;
}

function ResearchTimelinePanel({ t }: { t: NonNullable<ShadowOutcomes["timeline"]> }) {
  const rows: { label: string; n: number; color: string }[] = [
    { label: "< 24h",     n: t.buckets.lt24h, color: C.info },
    { label: "1–3 Tage",  n: t.buckets.d1_3,  color: C.info },
    { label: "3–5 Tage",  n: t.buckets.d3_5,  color: C.warn },
    { label: "5–7 Tage",  n: t.buckets.d5_7,  color: C.warn },
    { label: "> 7 Tage",  n: t.buckets.gt7d,  color: C.ok  },
  ];
  const maxN = Math.max(1, ...rows.map(r => r.n));

  return (
    <div style={{ ...card, margin: 0 }}>
      <p style={{ ...lbl, margin: "0 0 0.6rem" }}>Research Timeline</p>
      <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.7rem" }}>
        <KpiCard label="Resolved" value={t.resolved} color={C.ok}   />
        <KpiCard label="Pending"  value={t.pending}  color={C.warn} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem", marginBottom: "0.7rem" }}>
        {rows.map(r => (
          <div key={r.label} style={{ display: "grid", gridTemplateColumns: "70px 1fr 52px", alignItems: "center", gap: "0.5rem" }}>
            <span style={{ color: C.dim, fontSize: "0.72rem" }}>{r.label}</span>
            <MiniBar pct={(r.n / maxN) * 100} color={r.color} />
            <span style={{ color: C.text, fontSize: "0.74rem", fontWeight: 600, textAlign: "right" as const }}>{r.n.toLocaleString("de-DE")}</span>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", borderTop: `1px solid ${C.border}`, paddingTop: "0.5rem", gap: "0.5rem" }}>
        <div>
          <div style={{ ...lbl, marginBottom: "1px" }}>Ältester offener Post</div>
          <div style={{ color: C.text, fontWeight: 700, fontSize: "0.92rem" }}>{fmtHoursDH(t.oldestPendingHours)}</div>
        </div>
        <div style={{ textAlign: "right" as const }}>
          <div style={{ ...lbl, marginBottom: "1px" }}>Geschätzte Auflösung</div>
          <div style={{ color: t.nextResolutionHours === 0 ? C.ok : C.info, fontWeight: 700, fontSize: "0.92rem" }}>
            {t.nextResolutionHours === null ? "—" : t.nextResolutionHours === 0 ? "bereit · nächster Lauf" : `≈ ${fmtHoursDH(t.nextResolutionHours)}`}
          </div>
        </div>
      </div>
    </div>
  );
}

function DataReadinessPanel({ r }: { r: NonNullable<ShadowOutcomes["readiness"]> }) {
  const barColor = r.score >= 80 ? C.ok : r.score >= 40 ? C.warn : C.info;
  return (
    <div style={{ ...card, margin: 0 }}>
      <p style={{ ...lbl, margin: "0 0 0.6rem" }}>Training Data Readiness</p>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: "0.3rem" }}>
        <span style={{ color: barColor, fontWeight: 800, fontSize: "1.7rem", lineHeight: 1 }}>{r.score}%</span>
        <span style={{ color: C.dim, fontSize: "0.72rem" }}>
          {r.resolved.toLocaleString("de-DE")} / {r.targetResolved.toLocaleString("de-DE")} Outcomes
        </span>
      </div>
      <MiniBar pct={r.score} color={barColor} />
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.5rem", marginTop: "0.8rem" }}>
        <MetricCell label="Resolved Outcomes" value={r.resolved.toLocaleString("de-DE")} color={C.ok}   />
        <MetricCell label="Pending"           value={r.pending.toLocaleString("de-DE")}  color={C.warn} />
        <MetricCell label="Research Coverage"  value={r.coverageDays >= 1 ? `${Math.round(r.coverageDays)} Tage` : "< 1 Tag"} color={C.purple} />
        <MetricCell label="Model Benchmark Ready" value={r.benchmarkReady ? "✓ bereit" : "✗ noch nicht"} color={r.benchmarkReady ? C.ok : C.dim} />
      </div>
    </div>
  );
}

// ── Modell-Arena: v3 vs. v4 ───────────────────────────────────────────────────
// Zwei hart getrennte Sichten:
//   „Direkter Vergleich" — beide Modelle auf identischen resolved Kandidaten
//                          (nur Rows, die v3 UND v4 gescort haben). Ground Truth.
//   „Prognose"           — v3 über den Gesamtbestand vs. v4 über seine eigenen
//                          Rows; unterschiedliche Zeiträume → nur Näherung.

type ArenaMode = "matched" | "forecast";

function fmtPctOrDash(v: number | null | undefined): string { return v != null ? `${v}%` : "—"; }

function DeltaChip({ a, b }: { a: number | null | undefined; b: number | null | undefined }) {
  if (a == null || b == null) return null;
  const d = Math.round((a - b) * 10) / 10;
  const col = d > 0 ? C.ok : d < 0 ? C.err : C.dim;
  return <span style={{ ...tagStyle(col), fontSize: "0.66rem" }}>{d >= 0 ? "+" : ""}{d}pp vs v3</span>;
}

function MiniConfusion({ cm }: { cm: { tp: number; fp: number; fn: number; tn: number } }) {
  const cell = (label: string, v: number, col: string) => (
    <div style={{ background: col + "12", border: `1px solid ${col}33`, borderRadius: "5px", padding: "0.25rem 0.4rem", textAlign: "center" as const }}>
      <div style={{ color: C.dim, fontSize: "0.62rem", fontWeight: 600 }}>{label}</div>
      <div style={{ color: col, fontWeight: 700, fontSize: "0.85rem" }}>{v.toLocaleString("de-DE")}</div>
    </div>
  );
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.3rem" }}>
      {cell("TP · Vote war gut", cm.tp, C.ok)}
      {cell("FP · VP verbrannt", cm.fp, C.err)}
      {cell("FN · verpasst", cm.fn, C.warn)}
      {cell("TN · korrekt geskippt", cm.tn, C.dim)}
    </div>
  );
}

// Gemeinsame Form für beide Sichten — matched liefert alle Felder, forecast nur cm + metrics.
interface ArenaSide {
  cm: { tp: number; fp: number; fn: number; tn: number };
  metrics: { precision: number | null; recall: number | null; f1: number | null };
  n: number;
  voteRatePct?: number | null;
  meridianVote?: number | null;
  meridianSkip?: number | null;
  separation?: number | null;
  captureRatePct?: number | null;
}

function ArenaModelCard({ title, color, side, reference }: {
  title: string; color: string; side: ArenaSide; reference?: ArenaSide;
}) {
  const m = side.metrics;
  const metricRow = (label: string, v: number | null, refV: number | null | undefined) => (
    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "0.4rem" }}>
      <span style={{ ...lbl, margin: 0 }}>{label}</span>
      <span style={{ display: "flex", alignItems: "baseline", gap: "0.35rem" }}>
        {reference && <DeltaChip a={v} b={refV} />}
        <span style={{ color: v !== null && v >= 60 ? C.ok : C.warn, fontWeight: 800, fontSize: "1.15rem" }}>{fmtPctOrDash(v)}</span>
      </span>
    </div>
  );
  return (
    <div style={{ ...card, margin: 0, borderTop: `3px solid ${color}` }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
        <span style={{ color, fontWeight: 800, fontSize: "0.9rem" }}>{title}</span>
        <span style={{ color: C.dim, fontSize: "0.7rem" }}>n = {side.n.toLocaleString("de-DE")}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem", marginBottom: "0.6rem" }}>
        {metricRow("Precision", m.precision, reference?.metrics.precision)}
        {metricRow("Recall",    m.recall,    reference?.metrics.recall)}
        {metricRow("F1-Score",  m.f1,        reference?.metrics.f1)}
      </div>
      <MiniConfusion cm={side.cm} />
      {(side.voteRatePct != null || side.meridianVote != null || side.captureRatePct != null) && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.3rem 0.6rem", marginTop: "0.6rem", fontSize: "0.74rem" }}>
          {side.voteRatePct != null && (
            <span style={{ color: C.dim }}>Vote-Rate <b style={{ color: C.text }}>{side.voteRatePct}%</b></span>
          )}
          {side.captureRatePct != null && (
            <span style={{ color: C.dim }}>Capture-Rate <b style={{ color: C.text }}>{side.captureRatePct}%</b></span>
          )}
          {side.meridianVote != null && (
            <span style={{ color: C.dim }}>Meridian Vote <b style={{ color: C.ok }}>{side.meridianVote.toFixed(2)} SBD</b></span>
          )}
          {side.meridianSkip != null && (
            <span style={{ color: C.dim }}>Meridian Skip <b style={{ color: C.text }}>{side.meridianSkip.toFixed(2)} SBD</b></span>
          )}
          {side.separation != null && (
            <span style={{ color: C.dim, gridColumn: "1 / -1" }}>
              Trennschärfe <b style={{ color: C.purple }}>{side.separation.toFixed(1)}×</b> (Meridian Vote ÷ Skip)
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Disagreement-Analyse: wo widersprechen sich die Modelle, und wer hatte recht?
function AgreementPanel({ ag, n, thr }: { ag: NonNullable<MatchedComparison>["agreement"]; n: number; thr: number }) {
  const cell = (label: string, s: MatchedCellStats, col: string) => (
    <div style={{ background: col + "0e", border: `1px solid ${col}33`, borderRadius: "6px", padding: "0.5rem 0.6rem" }}>
      <div style={{ color: col, fontWeight: 700, fontSize: "0.75rem", marginBottom: "0.2rem" }}>{label}</div>
      <div style={{ color: C.text, fontSize: "0.78rem" }}>
        n = <b>{s.n.toLocaleString("de-DE")}</b>
        <span style={{ color: C.dim }}> · Median {s.medianPayout !== null ? s.medianPayout.toFixed(2) + " SBD" : "—"}</span>
      </div>
      <div style={{ color: C.dim, fontSize: "0.72rem" }}>davon gut (≥{thr} SBD): <b style={{ color: s.goodPct !== null && s.goodPct >= 50 ? C.ok : C.warn }}>{fmtPctOrDash(s.goodPct)}</b></div>
    </div>
  );
  // Wer hatte bei Widerspruch recht? onlyV3 gut → v4 hat zu streng geskippt;
  // onlyV3 schlecht → v4s Ablehnung war berechtigt.
  const verdict = (() => {
    if (ag.onlyV3.n === 0 && ag.onlyV4.n === 0) return "Keine Widersprüche in der Kohorte.";
    const parts: string[] = [];
    if (ag.onlyV3.n > 0) {
      const g = ag.onlyV3.goodPct ?? 0;
      parts.push(g < 50
        ? `Wo nur v3 votet, sind nur ${g}% der Posts gut — v4s Skips waren überwiegend berechtigt.`
        : `Wo nur v3 votet, sind ${g}% der Posts gut — v4 skippt hier zu streng.`);
    }
    if (ag.onlyV4.n > 0) {
      const g = ag.onlyV4.goodPct ?? 0;
      parts.push(g >= 50
        ? `Wo nur v4 votet, sind ${g}% gut (Median ${ag.onlyV4.medianPayout?.toFixed(1) ?? "—"} SBD) — v4 erwischt Perlen, die v3 ablehnt.`
        : `Wo nur v4 votet, sind nur ${g}% gut — v4 votet hier zu großzügig.`);
    }
    return parts.join(" ");
  })();
  return (
    <div style={{ marginTop: "0.75rem" }}>
      <p style={{ ...lbl, margin: "0 0 0.4rem" }}>
        Wo widersprechen sich die Modelle? · Übereinstimmung {fmtPctOrDash(ag.agreementPct)} von {n.toLocaleString("de-DE")}
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.5rem" }}>
        {cell("Beide voten", ag.bothVote, C.ok)}
        {cell("Nur v3 votet", ag.onlyV3, C.info)}
        {cell("Nur v4 votet", ag.onlyV4, C.purple)}
        {cell("Beide skippen", ag.bothSkip, C.dim)}
      </div>
      <p style={{ color: C.text, fontSize: "0.78rem", margin: "0.5rem 0 0", background: C.bg1, border: `1px solid ${C.border}`, borderRadius: "6px", padding: "0.4rem 0.6rem" }}>
        ⚖ {verdict}
      </p>
    </div>
  );
}

// Operating-Point-Kurve: eine Metrik über die Payout-Schwelle, v3 vs. v4.
// Handgerolltes SVG wie Sparkline/DiscoveryScatter — keine Chart-Lib im Projekt.
function SweepChart({ sweep, metric, currentThr, title }: {
  sweep: NonNullable<MatchedComparison>["sweep"];
  metric: "precision" | "recall" | "f1";
  currentThr: number;
  title: string;
}) {
  const W = 320, H = 180, padL = 34, padR = 30, padT = 12, padB = 26;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const x = (i: number) => padL + (sweep.length > 1 ? (i / (sweep.length - 1)) * plotW : plotW / 2);
  const y = (v: number) => padT + (1 - v / 100) * plotH;
  const line = (pick: (s: typeof sweep[number]) => number | null) =>
    sweep.map((s, i) => ({ i, v: pick(s) })).filter(p => p.v !== null) as Array<{ i: number; v: number }>;
  const v3pts = line(s => s.v3[metric]);
  const v4pts = line(s => s.v4[metric]);
  const path = (pts: Array<{ i: number; v: number }>) => pts.map((p, k) => `${k === 0 ? "M" : "L"}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const curIdx = sweep.findIndex(s => s.threshold === currentThr);
  return (
    <div>
      <p style={{ ...lbl, margin: "0 0 0.25rem" }}>{title}</p>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: W, display: "block" }}>
        {[0, 25, 50, 75, 100].map(t => (
          <g key={t}>
            <line x1={padL} y1={y(t)} x2={padL + plotW} y2={y(t)} stroke={C.border} strokeWidth="0.5" strokeDasharray="2 3" />
            <text x={padL - 5} y={y(t) + 3} textAnchor="end" fontSize="8.5" fill={C.dim}>{t}</text>
          </g>
        ))}
        {sweep.map((s, i) => (
          <text key={i} x={x(i)} y={padT + plotH + 13} textAnchor="middle" fontSize="8.5" fill={C.dim}>{s.threshold}</text>
        ))}
        <text x={padL + plotW / 2} y={H - 2} textAnchor="middle" fontSize="8.5" fill={C.dim}>„gut"-Schwelle (SBD)</text>
        {curIdx >= 0 && (
          <line x1={x(curIdx)} y1={padT} x2={x(curIdx)} y2={padT + plotH} stroke={C.warn} strokeWidth="1" strokeDasharray="3 3" />
        )}
        <path d={path(v3pts)} fill="none" stroke={C.info}   strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <path d={path(v4pts)} fill="none" stroke={C.purple} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {v3pts.map(p => <circle key={`a${p.i}`} cx={x(p.i)} cy={y(p.v)} r="2.6" fill={C.info} />)}
        {v4pts.map(p => <circle key={`b${p.i}`} cx={x(p.i)} cy={y(p.v)} r="2.6" fill={C.purple} />)}
        {v3pts.length > 0 && (
          <text x={x(v3pts[v3pts.length - 1].i) + 4} y={y(v3pts[v3pts.length - 1].v) + 3} fontSize="9" fontWeight="700" fill={C.info}>v3</text>
        )}
        {v4pts.length > 0 && (
          <text x={x(v4pts[v4pts.length - 1].i) + 4} y={y(v4pts[v4pts.length - 1].v) + 3} fontSize="9" fontWeight="700" fill={C.purple}>v4</text>
        )}
      </svg>
    </div>
  );
}

function ModelArenaSection({ shadow, payoutThr, setPayoutThr, onResolve, triggering, triggerMsg }: {
  shadow: ShadowOutcomes;
  payoutThr: number;
  setPayoutThr: (v: number) => void;
  onResolve: () => void;
  triggering: boolean;
  triggerMsg: string | null;
}) {
  const [mode, setMode] = useState<ArenaMode>("matched");
  const matched = shadow.matched ?? null;
  const v4 = shadow.v4;
  const cmFull = shadow.confusionMatrix;
  const v3FullN = cmFull.tp + cmFull.fp + cmFull.fn + cmFull.tn;

  const modeBtn = (m: ArenaMode, label: string, col: string) => (
    <button type="button" onClick={() => setMode(m)}
      style={{ ...btnStyle(mode === m ? col : C.border), fontWeight: mode === m ? 700 : 400, fontSize: "0.8rem", padding: "0.35rem 0.8rem" }}>
      {label}
    </button>
  );

  // Sichten normalisieren
  const matchedV3: ArenaSide | null = matched ? { ...matched.v3, cm: matched.v3.confusionMatrix, n: matched.n } : null;
  const matchedV4: ArenaSide | null = matched ? { ...matched.v4, cm: matched.v4.confusionMatrix, n: matched.n } : null;
  const forecastV3: ArenaSide = {
    cm: cmFull, metrics: shadow.metrics, n: v3FullN,
    voteRatePct: v3FullN > 0 ? Math.round(((cmFull.tp + cmFull.fp) / v3FullN) * 1000) / 10 : null,
    meridianVote: shadow.meridian?.vote ?? undefined,
    meridianSkip: shadow.meridian?.skip ?? undefined,
  };
  const forecastV4: ArenaSide | null = v4 && v4.scored > 0 ? {
    cm: v4.confusionMatrix, metrics: v4.metrics, n: v4.scored,
    voteRatePct: v4.scored > 0 ? Math.round(((v4.confusionMatrix.tp + v4.confusionMatrix.fp) / v4.scored) * 1000) / 10 : null,
  } : null;

  return (
    <div style={card}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "0.5rem", marginBottom: "0.6rem" }}>
        <p style={{ ...lbl, margin: 0, fontSize: "0.78rem" }}>⚖ Modell-Arena — v3 vs. v4{v4?.version ? ` (${v4.version})` : ""}</p>
        <div style={{ display: "flex", gap: "0.4rem", alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ color: C.dim, fontSize: "0.73rem" }}>„gut" ab (SBD)</label>
          <input type="number" min="0.1" step="0.1" value={payoutThr}
            onChange={e => setPayoutThr(parseFloat(e.target.value) || 1.0)}
            style={{ width: "60px", fontSize: "0.77rem", padding: "0.2rem 0.3rem", border: `1px solid ${C.border}`, borderRadius: "4px", background: C.bg1, color: C.text }} />
          <button onClick={onResolve} disabled={triggering} style={btnStyle(C.purple)}>
            {triggering ? "Startet…" : "▶ Resolver jetzt"}
          </button>
        </div>
      </div>

      {triggerMsg && (
        <div style={{ background: C.purple + "18", border: `1px solid ${C.purple}44`, borderRadius: "5px", padding: "0.4rem 0.75rem", marginBottom: "0.6rem", color: C.purple, fontSize: "0.78rem" }}>
          {triggerMsg}
        </div>
      )}

      {/* Sicht-Umschalter — die zentrale Unterscheidung, auf einen Blick */}
      <div style={{ display: "flex", gap: "0.4rem", marginBottom: "0.5rem", flexWrap: "wrap" }}>
        {modeBtn("matched",  "⚖ Direkter Vergleich · gleiche Kandidaten", C.ok)}
        {modeBtn("forecast", "🔮 Prognose · Gesamtbestand", C.warn)}
      </div>

      {mode === "matched" ? (
        <div style={{ background: C.ok + "10", border: `1px solid ${C.ok}44`, borderRadius: "6px", padding: "0.45rem 0.7rem", marginBottom: "0.75rem" }}>
          <span style={{ ...tagStyle(C.ok), marginRight: "0.5rem" }}>GROUND TRUTH</span>
          <span style={{ color: C.text, fontSize: "0.78rem" }}>
            Beide Modelle auf <b>denselben {matched ? matched.n.toLocaleString("de-DE") : 0} resolved Kandidaten</b> —
            nur Rows, die v3 und v4 real nebeneinander gescort haben. Der einzige faire Vergleich.
            {matched?.baseRateGoodPct != null && <> Basisrate „gut": <b>{matched.baseRateGoodPct}%</b>.</>}
          </span>
        </div>
      ) : (
        <div style={{ background: C.warn + "12", border: `1px solid ${C.warn}55`, borderRadius: "6px", padding: "0.45rem 0.7rem", marginBottom: "0.75rem" }}>
          <span style={{ ...tagStyle(C.warn), marginRight: "0.5rem" }}>NUR PROGNOSE</span>
          <span style={{ color: C.text, fontSize: "0.78rem" }}>
            v3 über <b>{v3FullN.toLocaleString("de-DE")}</b> Rows (gesamte Historie), v4 über <b>{v4?.scored.toLocaleString("de-DE") ?? 0}</b> Rows
            (erst seit v4-Deploy) — <b>unterschiedliche Zeiträume und Kandidatenmengen</b>. Trends ablesen, keine Modellentscheidung treffen.
          </span>
        </div>
      )}

      {mode === "matched" && (!matched || matched.n === 0) ? (
        <p style={{ color: C.dim, fontSize: "0.82rem" }}>
          Noch keine gemeinsame Kohorte. {v4ReadinessHint(v4, shadow.timeline?.windowHours ?? 180)}
        </p>
      ) : mode === "matched" && matchedV3 && matchedV4 ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(270px, 1fr))", gap: "0.75rem" }}>
            <ArenaModelCard title="v3 · Produktionsmodell" color={C.info} side={matchedV3} />
            <ArenaModelCard title="v4 · Forschungsmodell"  color={C.purple} side={matchedV4} reference={matchedV3} />
          </div>
          {matched && <AgreementPanel ag={matched.agreement} n={matched.n} thr={shadow.thresholds.goodPayoutThreshold} />}
          {matched && matched.sweep.length > 1 && (
            <div style={{ marginTop: "0.85rem", borderTop: `1px solid ${C.border}`, paddingTop: "0.6rem" }}>
              <p style={{ ...lbl, margin: "0 0 0.5rem" }}>
                Operating Point: Metriken über die „gut"-Schwelle · gestrichelte Linie = aktuelle Schwelle ({shadow.thresholds.goodPayoutThreshold} SBD)
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "0.75rem" }}>
                <SweepChart sweep={matched.sweep} metric="precision" currentThr={shadow.thresholds.goodPayoutThreshold} title="Precision (%)" />
                <SweepChart sweep={matched.sweep} metric="recall"    currentThr={shadow.thresholds.goodPayoutThreshold} title="Recall (%)" />
              </div>
              <details style={{ marginTop: "0.5rem" }}>
                <summary style={{ color: C.dim, fontSize: "0.75rem", cursor: "pointer" }}>Zahlen als Tabelle</summary>
                <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.77rem", marginTop: "0.4rem" }}>
                  <thead>
                    <tr style={{ borderBottom: `1px solid ${C.border}` }}>
                      {["Schwelle", "Basisrate", "v3 Prec", "v3 Rec", "v3 F1", "v4 Prec", "v4 Rec", "v4 F1"].map(h => (
                        <th key={h} style={{ textAlign: "right", padding: "0.25rem 0.5rem", color: C.dim, fontWeight: 600, fontSize: "0.7rem" }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {matched.sweep.map(s => (
                      <tr key={s.threshold} style={{ borderBottom: `1px solid ${C.border}44`, background: s.threshold === shadow.thresholds.goodPayoutThreshold ? C.warn + "0e" : undefined }}>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.text, fontWeight: 600 }}>{s.threshold} SBD</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.dim }}>{fmtPctOrDash(s.baseRatePct)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.info }}>{fmtPctOrDash(s.v3.precision)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.info }}>{fmtPctOrDash(s.v3.recall)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.info }}>{fmtPctOrDash(s.v3.f1)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.purple }}>{fmtPctOrDash(s.v4.precision)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.purple }}>{fmtPctOrDash(s.v4.recall)}</td>
                        <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", color: C.purple }}>{fmtPctOrDash(s.v4.f1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </div>
          )}
        </>
      ) : mode === "forecast" ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(270px, 1fr))", gap: "0.75rem" }}>
            <ArenaModelCard title="v3 · gesamte Historie" color={C.info} side={forecastV3} />
            {forecastV4
              ? <ArenaModelCard title="v4 · eigener Zeitraum" color={C.purple} side={forecastV4} />
              : <div style={{ ...card, margin: 0, display: "flex", alignItems: "center" }}>
                  <p style={{ color: C.dim, fontSize: "0.8rem", margin: 0 }}>{v4ReadinessHint(v4, shadow.timeline?.windowHours ?? 180)}</p>
                </div>}
          </div>
          {v4 && v4.scored > 0 && (
            <p style={{ color: C.dim, fontSize: "0.74rem", margin: "0.6rem 0 0" }}>
              v4 Autor-Prior: {v4.authorPrior.priorUsed.toLocaleString("de-DE")} × verwendet · {v4.authorPrior.withHistory.toLocaleString("de-DE")} × echte Historie
              {v4.authorPrior.avgPrior !== null ? ` · Ø Prior ${v4.authorPrior.avgPrior}` : ""}
              {v4.pending > 0 ? ` · ${v4.pending.toLocaleString("de-DE")} v4-Rows warten auf Resolution` : ""}
            </p>
          )}
        </>
      ) : null}
    </div>
  );
}


// ── Author Trust Section (Section F) ─────────────────────────────────────────

function precColor(pct: number): string {
  if (pct >= 80) return C.ok;
  if (pct >= 60) return C.warn;
  return C.err;
}

function AuthorTrustSection({ session }: { session: AuthSession }) {
  const [data, setData]     = useState<AuthorTrustRanking | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState<string | null>(null);
  const [minN, setMinN]     = useState(5);
  const [tab, setTab]       = useState<"trusted" | "worst" | "all">("trusted");

  const load = () => {
    setLoading(true);
    fetchAuthorTrust(session.token, { minResolved: minN })
      .then(d => { setData(d); setLoading(false); })
      .catch(e => { setError(String(e)); setLoading(false); });
  };

  useEffect(() => { load(); }, [minN]);

  const tblHead: React.CSSProperties = { ...lbl, padding: "0.4rem 0.5rem", textAlign: "left" as const, borderBottom: `1px solid ${C.border}` };
  const tblCell: React.CSSProperties = { padding: "0.35rem 0.5rem", fontSize: "0.82rem", borderBottom: `1px solid ${C.border}22` };

  const rows = data ? (tab === "trusted" ? data.trusted : tab === "worst" ? data.worst : data.all) : [];

  return (
    <div style={{ ...card, marginTop: "1rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" }}>
        <p style={{ ...lbl, margin: 0 }}>F — Autor-Vertrauen (Shadow-Precision)</p>
        <div style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}>
          <span style={{ ...lbl, margin: 0 }}>Min. Votes:</span>
          {[5, 10, 20].map(n => (
            <button key={n} onClick={() => setMinN(n)} style={{ ...btnStyle(n === minN ? C.info : C.border), fontWeight: n === minN ? 700 : 400 }}>{n}</button>
          ))}
        </div>
      </div>

      <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.75rem" }}>
        {(["trusted", "worst", "all"] as const).map(t => (
          <button key={t} onClick={() => setTab(t)} style={{ ...btnStyle(t === tab ? C.info : C.border), fontWeight: t === tab ? 700 : 400 }}>
            {t === "trusted" ? `✓ Bewährt (${data?.trusted.length ?? "—"})` : t === "worst" ? `✗ Problematisch (${data?.worst.length ?? "—"})` : `Alle (${data?.all.length ?? "—"})`}
          </button>
        ))}
      </div>

      {loading && <p style={{ color: C.dim, padding: "1rem 0" }}>Lade Autor-Vertrauen…</p>}
      {error   && <p style={{ color: C.err }}>{error}</p>}
      {!loading && !error && data && (
        <>
          {rows.length === 0 ? (
            <p style={{ color: C.dim, fontSize: "0.85rem" }}>Keine Autoren mit ≥{minN} resolved Votes in dieser Kategorie.</p>
          ) : (
            <div style={{ overflowX: "auto" as const }}>
              <table style={{ width: "100%", borderCollapse: "collapse" as const, fontSize: "0.83rem" }}>
                <thead>
                  <tr>
                    <th style={tblHead}>Autor</th>
                    <th style={{ ...tblHead, textAlign: "center" as const }}>Precision</th>
                    <th style={{ ...tblHead, textAlign: "center" as const }}>TP</th>
                    <th style={{ ...tblHead, textAlign: "center" as const }}>FP</th>
                    <th style={{ ...tblHead, textAlign: "center" as const }}>Votes</th>
                    <th style={{ ...tblHead, textAlign: "right" as const }}>Ø Payout</th>
                    <th style={tblHead}>Kategorie</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r: AuthorTrustEntry) => (
                    <tr key={r.author}>
                      <td style={tblCell}>
                        <a href={`https://steemit.com/@${r.author}`} target="_blank" rel="noreferrer"
                          style={{ color: C.info, textDecoration: "none", fontWeight: 500 }}>
                          @{r.author}
                        </a>
                      </td>
                      <td style={{ ...tblCell, textAlign: "center" as const }}>
                        <span style={{ ...tagStyle(precColor(r.precisionPct)), fontSize: "0.78rem" }}>
                          {r.precisionPct.toFixed(1)}%
                        </span>
                      </td>
                      <td style={{ ...tblCell, textAlign: "center" as const, color: C.ok, fontWeight: 600 }}>{r.tp}</td>
                      <td style={{ ...tblCell, textAlign: "center" as const, color: r.fp > 0 ? C.err : C.dim }}>{r.fp}</td>
                      <td style={{ ...tblCell, textAlign: "center" as const, color: C.dim }}>{r.n}</td>
                      <td style={{ ...tblCell, textAlign: "right" as const, color: C.dim }}>
                        {r.avgPayout !== null ? `$${r.avgPayout.toFixed(2)}` : "—"}
                      </td>
                      <td style={tblCell}>
                        {r.category ? <span style={tagStyle(C.purple)}>{r.category}</span> : <span style={{ color: C.dim }}>—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p style={{ color: C.dim, fontSize: "0.72rem", marginTop: "0.5rem" }}>
            Bewährt = Precision ≥ 70% · Problematisch = Precision &lt; 50% · Threshold: ≥{minN} resolved Votes, Payout-Gate 1 SBD
          </p>
        </>
      )}
    </div>
  );
}

// ── Research Lab ─────────────────────────────────────────────────────────────

function computeDataQuality(r: LiveVoteReport): { score: number; factors: Array<{ label: string; pts: number; max: number }> } {
  const daysSince = r.firstVotedAt
    ? Math.round((Date.now() - Date.parse(r.firstVotedAt)) / 86_400_000)
    : 0;

  const votePts = r.realized >= 500 ? 40 : r.realized >= 200 ? 35 : r.realized >= 100 ? 25 : r.realized >= 50 ? 15 : 0;
  const authPts = r.distinctAuthors >= 20 ? 25 : r.distinctAuthors >= 10 ? 18 : r.distinctAuthors >= 5 ? 10 : r.distinctAuthors >= 1 ? 4 : 0;
  const commPts = r.distinctCommunities >= 15 ? 15 : r.distinctCommunities >= 8 ? 10 : r.distinctCommunities >= 3 ? 5 : 0;
  const timePts = daysSince >= 90 ? 20 : daysSince >= 30 ? 14 : daysSince >= 7 ? 8 : 0;

  return {
    score: votePts + authPts + commPts + timePts,
    factors: [
      { label: `${r.realized} realisierte Votes`,        pts: votePts, max: 40 },
      { label: `${r.distinctAuthors} Autoren`,           pts: authPts, max: 25 },
      { label: `${r.distinctCommunities} Communities`,   pts: commPts, max: 15 },
      { label: `${daysSince} Tage Beobachtungszeitraum`, pts: timePts, max: 20 },
    ],
  };
}

function modelWinner(mc: NonNullable<LiveVoteReport["modelComparison"]>): string | null {
  if (mc.n < 50) return null;
  let wWins = 0, rWins = 0;
  if (mc.weight.mae  < mc.rshares.mae)  wWins++; else rWins++;
  if (mc.weight.rmse < mc.rshares.rmse) wWins++; else rWins++;
  if (mc.weight.mape !== null && mc.rshares.mape !== null) {
    if (mc.weight.mape < mc.rshares.mape) wWins++; else rWins++;
  }
  if (wWins > rWins) return "Weight";
  if (rWins > wWins) return "Rshares";
  return "Unentschieden";
}

function TdCell({ value }: { value: string | number | null }) {
  return (
    <td style={{ padding: "0.3rem 0.6rem", fontSize: "0.8rem", color: value === null ? C.dim : C.text, textAlign: "right" as const }}>
      {value === null ? "–" : value}
    </td>
  );
}

// ── Timing-Analyse: EINE Tabelle mit Metrik-Tabs ─────────────────────────────
// Ersetzt die fünf früher duplizierten Delay-Bucket-Tabellen (C/D/E/F/H) durch
// einen Rahmen: gleiche Delay-Zeilen, die Tabs wechseln nur die Spalten.

type TimingTab = "sp" | "post" | "dist" | "hit" | "v4miss" | "scatter";

function TimingAnalysisSection({ report }: { report: LiveVoteReport }) {
  const [tab, setTab] = useState<TimingTab>("sp");
  const [pctMetric, setPctMetric] = useState<"final" | "growth" | "sp">("final");

  const thStyle: React.CSSProperties = { textAlign: "right", padding: "0.3rem 0.6rem", color: C.dim, fontWeight: 600, fontSize: "0.72rem" };
  const thLeft:  React.CSSProperties = { textAlign: "left",  padding: "0.3rem 0.6rem", color: C.dim, fontWeight: 600, fontSize: "0.72rem" };
  const td = (v: React.ReactNode, opts?: { color?: string; bold?: boolean; left?: boolean }) => (
    <td style={{ padding: "0.3rem 0.6rem", textAlign: opts?.left ? "left" : "right", fontSize: "0.8rem", color: opts?.color ?? C.text, fontWeight: opts?.bold ? 600 : undefined }}>{v}</td>
  );

  const totalDelay = report.byDelay.reduce((s, b) => s + b.votes, 0);
  const bestDelay = report.byDelay
    .filter(b => b.avgCurationSp !== null)
    .sort((a, b) => (b.avgCurationSp ?? 0) - (a.avgCurationSp ?? 0))[0] ?? null;
  const avgSpAll = report.avgCurationSp;
  const discoveryPct = bestDelay && avgSpAll && avgSpAll > 0
    ? Math.round(((bestDelay.avgCurationSp! - avgSpAll) / avgSpAll) * 100)
    : null;

  const tabs: Array<{ id: TimingTab; label: string; desc: string }> = [
    { id: "sp",      label: "Curation-SP",        desc: "Ø realisierter Curation-SP unseres Votes je Delay-Fenster." },
    { id: "post",    label: "Post-Payout",         desc: "Beschreibt den Post, nicht unseren Vote: Werden gute Posts früh gefunden, oder ist unser Vote der Grund für den Erfolg?" },
    { id: "dist",    label: "Verteilung P25–P95",  desc: "Ausreißer verzerren den Mittelwert — Meridian (Median) & Percentile zeigen die echte Verteilung." },
    { id: "hit",     label: "Trefferquote",        desc: "Anteil der Posts über einer Payout-Schwelle. Discovery Score = 0,2·(>10) + 0,3·(>25) + 0,5·(>50)." },
    { id: "v4miss",  label: "v4 Missed",           desc: "Von v4 geskippte Posts, die dennoch ausgezahlt haben — Timing-Problem oder Einzelfälle?" },
    { id: "scatter", label: "Scatter",             desc: "Cluster statt Bucket-Durchschnitte: X = Delay (log) · Y = Post-Payout (log) · Farbe = Curation-SP." },
  ];

  return (
    <div style={card}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "0.5rem", marginBottom: "0.5rem" }}>
        <p style={{ ...lbl, margin: 0, fontSize: "0.78rem" }}>⏱ Timing-Analyse — reale Votes nach Delay</p>
        {bestDelay && (
          <span style={{ color: C.info, fontSize: "0.75rem", fontWeight: 600 }}>
            ★ Bestes Discovery-Fenster: {bestDelay.label} · Ø {bestDelay.avgCurationSp!.toFixed(4)} SP
            {discoveryPct !== null && discoveryPct > 0 && <span style={{ color: C.ok }}> (+{discoveryPct}% ggü. Gesamt-Ø)</span>}
          </span>
        )}
      </div>

      <div style={{ display: "flex", gap: "0.3rem", flexWrap: "wrap", borderBottom: `1px solid ${C.border}`, marginBottom: "0.5rem" }}>
        {tabs.map(t => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} style={{
            background: "none", border: "none", cursor: "pointer",
            padding: "0.35rem 0.7rem", fontSize: "0.77rem", fontWeight: tab === t.id ? 700 : 400,
            color: tab === t.id ? C.info : C.dim,
            borderBottom: tab === t.id ? `2px solid ${C.info}` : "2px solid transparent",
            marginBottom: "-1px",
          }}>{t.label}</button>
        ))}
      </div>
      <p style={{ fontSize: "0.73rem", color: C.dim, margin: "0 0 0.6rem" }}>{tabs.find(t => t.id === tab)?.desc}</p>

      {tab === "sp" && (
        report.byDelay.length === 0 ? <p style={{ color: C.dim, fontSize: "0.82rem" }}>Noch keine realisierten Votes mit Delay-Daten.</p> : (
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
            <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
              <th style={thLeft}>Delay</th><th style={thStyle}>Votes</th><th style={thStyle}>Anteil</th><th style={thStyle}>Ø SP</th>
            </tr></thead>
            <tbody>
              {report.byDelay.map(b => {
                const isBest = b.label === bestDelay?.label;
                return (
                  <tr key={b.label} style={{ borderBottom: `1px solid ${C.border}44`, background: isBest ? C.info + "0e" : undefined }}>
                    {td(<>{isBest ? "★ " : ""}{b.label}</>, { left: true, color: isBest ? C.info : C.text, bold: isBest })}
                    {td(b.votes)}
                    {td(totalDelay > 0 ? Math.round(b.votes / totalDelay * 100) + "%" : "–", { color: C.dim })}
                    {td(b.avgCurationSp !== null ? b.avgCurationSp.toFixed(4) : "–", { color: b.avgCurationSp !== null ? C.ok : C.dim })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      )}

      {tab === "post" && (
        report.byDelayVsPost.length === 0 ? <p style={{ color: C.dim, fontSize: "0.82rem" }}>Noch keine Daten (post_final_payout_sbd + delay + realisierter SP benötigt).</p> : (
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
            <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
              <th style={thLeft}>Delay</th><th style={thStyle}>Votes</th><th style={thStyle}>Ø Post-Payout (SBD)</th><th style={thStyle}>Meridian (Median)</th>
            </tr></thead>
            <tbody>
              {report.byDelayVsPost.map((b: DelayVsPostBucket) => {
                const maxAvg = Math.max(...report.byDelayVsPost.map(x => x.avgFinalPayoutSbd ?? 0));
                const isBest = b.avgFinalPayoutSbd !== null && b.avgFinalPayoutSbd === maxAvg && maxAvg > 0;
                return (
                  <tr key={b.label} style={{ borderBottom: `1px solid ${C.border}44`, background: isBest ? C.ok + "0e" : undefined }}>
                    {td(<>{isBest ? "★ " : ""}{b.label}</>, { left: true, color: isBest ? C.ok : C.text, bold: isBest })}
                    {td(b.votes)}
                    {td(b.avgFinalPayoutSbd !== null ? b.avgFinalPayoutSbd.toFixed(3) : "–", { color: b.avgFinalPayoutSbd !== null ? C.text : C.dim })}
                    {td(b.medianFinalPayoutSbd !== null ? b.medianFinalPayoutSbd.toFixed(3) : "–", { color: C.purple, bold: true })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      )}

      {tab === "dist" && (
        <>
          <div style={{ display: "flex", gap: "0.4rem", marginBottom: "0.6rem", flexWrap: "wrap" }}>
            {([["final", "Post-Payout (SBD)"], ["growth", "Growth Factor"], ["sp", "Curation-SP"]] as const).map(([k, label]) => (
              <button key={k} type="button" onClick={() => setPctMetric(k)} style={btnStyle(pctMetric === k ? C.info : C.border)}>{label}</button>
            ))}
          </div>
          {report.byDelayPercentiles.length === 0 ? <p style={{ color: C.dim, fontSize: "0.82rem" }}>Noch keine Verteilungsdaten.</p> : (
            <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
              <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                <th style={thLeft}>Delay</th><th style={thStyle}>n</th>
                <th style={thStyle}>P25</th><th style={thStyle}>Meridian</th>
                <th style={thStyle}>P75</th><th style={thStyle}>P90</th><th style={thStyle}>P95</th>
              </tr></thead>
              <tbody>
                {report.byDelayPercentiles.map(b => {
                  const p = pctMetric === "final" ? b.finalPayoutSbd : pctMetric === "growth" ? b.growthFactor : b.curationSp;
                  const dp = pctMetric === "sp" ? 4 : 2;
                  const fmt = (v: number | null) => v !== null ? v.toFixed(dp) : "–";
                  return (
                    <tr key={b.label} style={{ borderBottom: `1px solid ${C.border}44` }}>
                      {td(b.label, { left: true })}
                      {td(b.votes, { color: C.dim })}
                      {td(fmt(p.p25), { color: C.dim })}
                      {td(fmt(p.p50), { color: C.purple, bold: true })}
                      {td(fmt(p.p75), { color: C.dim })}
                      {td(fmt(p.p90), { color: C.dim })}
                      {td(fmt(p.p95), { color: C.dim })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === "hit" && (() => {
        const rows = report.byDelayHitRate;
        if (rows.length === 0) return <p style={{ color: C.dim, fontSize: "0.82rem" }}>Noch keine Daten.</p>;
        const bestScore = Math.max(...rows.map(r => r.discoveryScore));
        return (
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
            <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
              <th style={thLeft}>Delay</th><th style={thStyle}>n</th>
              <th style={thStyle}>&gt;5</th><th style={thStyle}>&gt;10</th><th style={thStyle}>&gt;25</th>
              <th style={thStyle}>&gt;50</th><th style={thStyle}>&gt;100</th><th style={thStyle}>Discovery Score</th>
            </tr></thead>
            <tbody>
              {rows.map(b => {
                const isBest = b.discoveryScore === bestScore && bestScore > 0;
                return (
                  <tr key={b.label} style={{ borderBottom: `1px solid ${C.border}44`, background: isBest ? C.purple + "0e" : undefined }}>
                    {td(<>{isBest ? "★ " : ""}{b.label}</>, { left: true, color: isBest ? C.purple : C.text, bold: isBest })}
                    {td(b.votes, { color: C.dim })}
                    {td(b.pctGt5.toFixed(0) + "%", { color: C.dim })}
                    {td(b.pctGt10.toFixed(0) + "%", { color: C.dim })}
                    {td(b.pctGt25.toFixed(0) + "%", { color: C.dim })}
                    {td(b.pctGt50.toFixed(0) + "%", { color: C.dim })}
                    {td(b.pctGt100.toFixed(0) + "%", { color: C.dim })}
                    {td(b.discoveryScore.toFixed(1), { color: isBest ? C.purple : C.text, bold: true })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        );
      })()}

      {tab === "v4miss" && (
        <>
          <p style={{ fontSize: "0.75rem", color: report.v4FalseNegatives.resolved === 0 ? C.dim : C.warn, margin: "0 0 0.6rem" }}>
            {report.v4FalseNegatives.note}
          </p>
          {report.v4FalseNegatives.byDelay.length > 0 && (
            <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
              <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                <th style={thLeft}>Delay</th><th style={thStyle}>Skips</th>
                <th style={thStyle}>&gt;{report.v4FalseNegatives.threshold} SBD</th>
                <th style={thStyle}>Ø Payout</th><th style={thStyle}>Meridian</th><th style={thStyle}>Max</th>
                <th style={thStyle}>Autor-Hist.</th><th style={thStyle}>Prior</th>
              </tr></thead>
              <tbody>
                {report.v4FalseNegatives.byDelay.map(b => (
                  <tr key={b.label} style={{ borderBottom: `1px solid ${C.border}44` }}>
                    {td(b.label, { left: true })}
                    {td(b.count)}
                    {td(b.highValueCount, { color: b.highValueCount > 0 ? C.warn : C.dim })}
                    {td(b.avgFinalPayoutSbd?.toFixed(2) ?? "–", { color: C.dim })}
                    {td(b.medianFinalPayoutSbd?.toFixed(2) ?? "–", { color: C.purple, bold: true })}
                    {td(b.maxFinalPayoutSbd?.toFixed(2) ?? "–", { color: C.dim })}
                    {td(b.withAuthorHistory, { color: C.dim })}
                    {td(b.withAuthorPrior, { color: C.dim })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === "scatter" && <DiscoveryScatter points={report.scatter} />}
    </div>
  );
}

// ── Datenbasis & Pipeline ─────────────────────────────────────────────────────

function DataQualityPanel({ report }: { report: LiveVoteReport }) {
  const quality   = computeDataQuality(report);
  const qualColor = quality.score >= 70 ? C.ok : quality.score >= 40 ? C.warn : C.err;
  return (
    <div style={{ ...card, margin: 0 }}>
      <p style={{ ...lbl, margin: "0 0 0.6rem" }}>Datenqualität — reale Votes</p>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", marginBottom: "0.5rem" }}>
        <div style={{ flex: 1, height: "6px", background: C.border, borderRadius: "3px" }}>
          <div style={{ width: `${quality.score}%`, height: "100%", background: qualColor, borderRadius: "3px", transition: "width 0.4s" }} />
        </div>
        <span style={{ fontWeight: 700, fontSize: "0.85rem", color: qualColor, minWidth: "2.5rem", textAlign: "right" }}>{quality.score} %</span>
      </div>
      <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap", marginBottom: "0.5rem" }}>
        {quality.factors.map(f => (
          <span key={f.label} style={{ ...tagStyle(f.pts > 0 ? C.ok : C.dim), fontSize: "0.7rem" }}>{f.label} · {f.pts}/{f.max}</span>
        ))}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.5rem" }}>
        <MetricCell label="Realisiert"  value={report.realized.toLocaleString("de-DE")} color={C.ok} />
        <MetricCell label="Pending"     value={report.pending.toLocaleString("de-DE")}  color={C.warn} />
        <MetricCell label="Autoren"     value={report.distinctAuthors.toLocaleString("de-DE")} color={C.purple} />
        <MetricCell label="Communities" value={report.distinctCommunities.toLocaleString("de-DE")} color={C.purple} />
      </div>
    </div>
  );
}

function ModelBenchmarkPanel({ report }: { report: LiveVoteReport }) {
  const mc = report.modelComparison;
  const winner = mc ? modelWinner(mc) : null;
  const thStyle: React.CSSProperties = { textAlign: "right", padding: "0.3rem 0.6rem", color: C.dim, fontWeight: 600, fontSize: "0.72rem" };
  const thLeft:  React.CSSProperties = { textAlign: "left",  padding: "0.3rem 0.6rem", color: C.dim, fontWeight: 600, fontSize: "0.72rem" };
  return (
    <div style={{ ...card, margin: 0 }}>
      <p style={{ ...lbl, margin: "0 0 0.6rem" }}>Weight vs. Rshares — Schätzmodell</p>
      {!mc ? (
        <p style={{ color: C.dim, fontSize: "0.82rem" }}>Noch keine Vergleichsdaten (beide Schätzwerte + realisierter SP nötig).</p>
      ) : (
        <>
          {winner && mc.n >= 50 ? (
            <div style={{ background: C.ok + "18", border: `1px solid ${C.ok}44`, borderRadius: "6px", padding: "0.35rem 0.6rem", marginBottom: "0.5rem" }}>
              <span style={{ color: C.ok, fontWeight: 700, fontSize: "0.78rem" }}>
                {winner === "Unentschieden" ? "⚖ Unentschieden" : `✓ Aktueller Sieger: ${winner}`}
              </span>
              <span style={{ color: C.dim, fontSize: "0.7rem", marginLeft: "0.5rem" }}>n={mc.n}</span>
            </div>
          ) : mc.n < 50 ? (
            <div style={{ background: C.warn + "18", border: `1px solid ${C.warn}44`, borderRadius: "6px", padding: "0.35rem 0.6rem", marginBottom: "0.5rem" }}>
              <span style={{ color: C.warn, fontSize: "0.75rem" }}>Nicht belastbar — n={mc.n}, mind. 50 nötig</span>
            </div>
          ) : null}
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "0.8rem" }}>
            <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
              <th style={thLeft}>Modell</th><th style={thStyle}>MAE</th><th style={thStyle}>RMSE</th><th style={thStyle}>MAPE</th>
            </tr></thead>
            <tbody>
              {([["Weight", mc.weight], ["Rshares", mc.rshares]] as const).map(([name, m]) => {
                const isWinner = winner === name;
                return (
                  <tr key={name} style={{ borderBottom: `1px solid ${C.border}44`, background: isWinner ? C.ok + "0e" : undefined }}>
                    <td style={{ padding: "0.3rem 0.6rem", fontWeight: 600, color: isWinner ? C.ok : C.text }}>{isWinner ? "✓ " : ""}{name}</td>
                    <TdCell value={m.mae.toFixed(4)} />
                    <TdCell value={m.rmse.toFixed(4)} />
                    <TdCell value={m.mape !== null ? (m.mape * 100).toFixed(1) + "%" : null} />
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p style={{ fontSize: "0.7rem", color: C.dim, margin: "0.4rem 0 0" }}>Niedrigerer Wert = besseres Modell.</p>
        </>
      )}
    </div>
  );
}

// ── Verpasste Chancen (beste False Negatives) ────────────────────────────────

function BestMissedPanel({ shadow }: { shadow: ShadowOutcomes }) {
  if (shadow.bestMissed.length === 0) return null;
  return (
    <div style={card}>
      <p style={{ ...lbl, margin: "0 0 0.4rem" }}>
        Beste verpasste Posts — v3 skip, aber ≥ {shadow.thresholds.goodPayoutThreshold} SBD Payout
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
        {shadow.bestMissed.map((p: ShadowMissedPost, i: number) => (
          <div key={i} style={{ display: "flex", gap: "0.6rem", alignItems: "center", fontSize: "0.77rem", padding: "0.3rem 0", borderBottom: `1px solid ${C.border}44`, flexWrap: "wrap" }}>
            <span style={{ color: C.warn, fontWeight: 700, minWidth: "55px" }}>{p.resolvedPayoutSbd.toFixed(3)} SBD</span>
            <span style={tagStyle(C.dim)}>{p.decision}</span>
            <span style={tagStyle(C.dim)}>{p.category ?? "—"}</span>
            {p.postScore !== null && <span style={{ color: C.dim, fontSize: "0.7rem" }}>score={p.postScore}</span>}
            <a href={p.steemitUrl} target="_blank" rel="noopener noreferrer"
              style={{ color: C.info, textDecoration: "none", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
              {p.title ?? `@${p.author}/${p.permlink}`}
            </a>
            <span style={{ color: C.dim, fontSize: "0.7rem", whiteSpace: "nowrap" as const }}>{fmtAge(p.runAt)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Research Lab — Hauptsektion ───────────────────────────────────────────────
// Aufbau: Hero-KPIs → Modell-Arena (Direkter Vergleich / Prognose) →
// Timing-Analyse (eine Tabelle, Tabs) → Datenbasis & Pipeline → Autoren & Verpasstes.

function ResearchLabSection({ session }: { session: AuthSession }) {
  const [report, setReport]       = useState<LiveVoteReport | null>(null);
  const [shadow, setShadow]       = useState<ShadowOutcomes | null>(null);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState<string | null>(null);
  const [payoutThr, setPayoutThr] = useState(1.0);
  const [triggering, setTriggering] = useState(false);
  const [triggerMsg, setTriggerMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchLiveVoteReport(session.token)
      .then(r => setReport(r))
      .catch(e => setError(e instanceof Error ? e.message : "Fehler beim Laden"));
  }, [session.token]);

  const loadShadow = () => {
    fetchShadowOutcomes(session.token, { goodPayoutThreshold: payoutThr })
      .then(s => { setShadow(s); setLoading(false); })
      .catch(e => { setError(e instanceof Error ? e.message : "Fehler beim Laden"); setLoading(false); });
  };
  useEffect(() => { loadShadow(); }, [payoutThr]);

  const triggerResolve = async () => {
    setTriggering(true);
    try {
      const r = await triggerShadowOutcomeResolver(session.token);
      setTriggerMsg(r.message);
      setTimeout(() => { setTriggerMsg(null); loadShadow(); }, 5000);
    } catch (e) {
      setTriggerMsg(e instanceof Error ? e.message : "Fehler");
    } finally {
      setTriggering(false);
    }
  };

  if (loading && !shadow) return <p style={{ color: C.dim, padding: "2rem", textAlign: "center" }}>Lade Research Lab…</p>;
  if (error && !shadow)   return <p style={{ color: C.err, padding: "1rem" }}>{error}</p>;
  if (!shadow) return null;

  const res = shadow.resolution;
  const readiness = shadow.readiness;
  const meridian  = shadow.meridian;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>

      {/* A3: operativer Modellstatus — welches Modell entscheidet im CoPilot */}
      <div style={{
        alignItems: "center", background: C.info + "12", border: `1px solid ${C.info}40`,
        borderRadius: "10px", display: "flex", gap: "0.6rem", padding: "0.6rem 0.9rem",
      }}>
        <span style={{ background: C.info, borderRadius: "6px", color: "#fff", fontSize: "0.66rem", fontWeight: 700, padding: "0.15rem 0.5rem" }}>v4</span>
        <p style={{ color: C.text, fontSize: "0.8rem", margin: 0 }}>
          <strong>v4 ist Entscheidungsmodell des CoPilot seit 2026-07-17</strong> (ADR-008).
          v3 läuft als Referenz weiter, v5 bleibt Shadow — alle Verdicts landen weiterhin in der Modell-Arena.
        </p>
      </div>

      {/* Hero-KPIs — der Zustand der Forschungsplattform auf einen Blick */}
      <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
        <KpiCard label="Resolved Outcomes" value={res.resolved.toLocaleString("de-DE")} color={C.ok}
          sub={`${res.unresolved.toLocaleString("de-DE")} pending · ${res.error} Errors`} />
        {readiness && (
          <KpiCard label="Training Readiness" value={`${readiness.score}%`} color={C.purple}
            sub={`Coverage ${readiness.coverageDays >= 1 ? Math.round(readiness.coverageDays) + " Tage" : "< 1 Tag"} · Benchmark ${readiness.benchmarkReady ? "✓" : "✗"}`} />
        )}
        {meridian?.baseRateGoodPct != null && (
          <KpiCard label="Basisrate „gut“" value={`${meridian.baseRateGoodPct}%`} color={C.info}
            sub={`Posts ≥ ${shadow.thresholds.goodPayoutThreshold} SBD im Gesamtbestand`} />
        )}
        {meridian?.vote != null && (
          <KpiCard label="Meridian Vote / Skip" value={`${meridian.vote.toFixed(2)} / ${meridian.skip?.toFixed(2) ?? "—"}`} color={C.purple}
            sub="Median-Payout (SBD) gevotet vs. geskippt" />
        )}
        {shadow.matched && (
          <KpiCard label="Matched Cohort" value={shadow.matched.n.toLocaleString("de-DE")} color={C.ok}
            sub="Kandidaten von v3 UND v4 gescort" />
        )}
      </div>

      <ModelArenaSection shadow={shadow} payoutThr={payoutThr} setPayoutThr={setPayoutThr}
        onResolve={() => void triggerResolve()} triggering={triggering} triggerMsg={triggerMsg} />

      {report ? <TimingAnalysisSection report={report} /> : (
        <div style={card}><p style={{ color: C.dim, fontSize: "0.82rem", margin: 0 }}>Lade Timing-Analyse…</p></div>
      )}

      {/* Datenbasis & Pipeline */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "0.75rem" }}>
        {shadow.timeline  && <ResearchTimelinePanel t={shadow.timeline} />}
        {shadow.readiness && <DataReadinessPanel r={shadow.readiness} />}
        {report && <DataQualityPanel report={report} />}
        {report && <ModelBenchmarkPanel report={report} />}
      </div>

      <BestMissedPanel shadow={shadow} />
      <AuthorTrustSection session={session} />
    </div>
  );
}


// ── Main AdminDashboard ───────────────────────────────────────────────────────

type Tab = "overview" | "votes" | "users" | "content" | "system" | "alerts" | "research";

export function AdminDashboard(props: { session: AuthSession }) {
  const [data, setData]       = useState<AdminCockpit | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);
  const [tab, setTab]         = useState<Tab>("overview");
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);

  async function load() {
    setLoading(true); setError(null);
    try { const d = await getAdminCockpit(props.session.token); setData(d); setLastRefresh(new Date()); }
    catch (e) { setError(e instanceof Error ? e.message : "load failed"); }
    finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, []);

  const tabs: Array<{ id: Tab; label: string; badge?: number }> = [
    { id: "overview",  label: "📊 Overview" },
    { id: "votes",     label: "🗳 Votes",        badge: data?.broadcasts.filter(b => b.status === "blocked").length },
    { id: "users",     label: "👥 Users",         badge: data?.users.total },
    { id: "content",   label: "📝 Content",       badge: data?.kpis.content.openDrafts },
    { id: "system",    label: "⚙ System" },
    { id: "alerts",    label: "🔔 Alerts",         badge: data?.health.warnings.length },
    { id: "research",  label: "🔬 Research Lab" },
  ];

  const warnings = data?.health.warnings ?? [];

  return (
    <div style={{ padding: "1rem 1.5rem" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "1rem", flexWrap: "wrap", gap: "0.5rem" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          <span style={{ color: C.warn, fontWeight: 700, fontSize: "1.05rem" }}>🛡 Admin Cockpit</span>
          <span style={tagStyle(C.warn)}>Owner</span>
          {lastRefresh && <span style={{ color: C.border, fontSize: "0.72rem" }}>Updated {fmtAge(lastRefresh.toISOString())}</span>}
        </div>
        <button onClick={() => void load()} disabled={loading} style={btnStyle(C.info)}>
          {loading ? "Loading…" : "↺ Refresh"}
        </button>
      </div>

      {/* Warnings banner */}
      {warnings.length > 0 && (
        <div style={{ background: "#2d2a0e", border: `1px solid ${C.warn}55`, borderRadius: "6px", padding: "0.5rem 0.75rem", marginBottom: "0.75rem", display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
          <span style={{ color: C.warn, fontWeight: 600, fontSize: "0.78rem" }}>⚠</span>
          {warnings.map(w => <span key={w} style={{ color: C.warn, fontSize: "0.77rem" }}>{w}</span>)}
        </div>
      )}

      {error && <div style={{ background: C.err + "22", border: `1px solid ${C.err}`, borderRadius: "6px", padding: "0.5rem 0.75rem", marginBottom: "0.75rem", color: C.err, fontSize: "0.82rem" }}>{error}</div>}

      {/* Tab nav */}
      <nav style={{ display: "flex", borderBottom: `1px solid ${C.border}`, marginBottom: "1rem", gap: 0 }}>
        {tabs.map(t => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} style={{
            background: "none", border: "none", cursor: "pointer",
            display: "flex", alignItems: "center", gap: "0.3rem",
            padding: "0.5rem 1rem", fontSize: "0.8rem", fontWeight: 500,
            color: tab === t.id ? C.warn : C.dim,
            borderBottom: tab === t.id ? `2px solid ${C.warn}` : "2px solid transparent",
            marginBottom: "-1px"
          }}>
            {t.label}
            {t.badge !== undefined && t.badge > 0 && (
              <span style={{ background: C.warn + "33", color: C.warn, borderRadius: "10px", padding: "0 0.3rem", fontSize: "0.65rem", fontWeight: 700 }}>{t.badge}</span>
            )}
          </button>
        ))}
      </nav>

      {/* Tab content */}
      {loading && !data ? (
        <p style={{ color: C.dim, textAlign: "center", padding: "3rem" }}>Loading cockpit data…</p>
      ) : data ? (
        <>
          {tab === "overview" && <OverviewSection d={data} session={props.session} />}
          {tab === "votes"    && <VotesSection broadcasts={data.broadcasts} />}
          {tab === "users"    && <div style={card}><UsersTable users={data.users.users} /></div>}
          {tab === "content"  && <ContentSection session={props.session} queueItems={data.contentQueue} />}
          {tab === "system"   && <SystemSection d={data} session={props.session} />}
          {tab === "research" && <ResearchLabSection session={props.session} />}
          {tab === "alerts"   && (
            <div style={card}>
              <p style={{ ...lbl, margin: "0 0 0.6rem" }}>Recent Notifications</p>
              {data.notifications.notifications.length === 0 ? (
                <p style={{ color: C.border, fontSize: "0.82rem" }}>No notifications in the last 24h.</p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                  {data.notifications.notifications.map((n, i) => (
                    <div key={i} style={{ display: "flex", gap: "0.75rem", fontSize: "0.77rem", padding: "0.3rem 0" }}>
                      <span style={{ color: C.dim, whiteSpace: "nowrap" as const }}>{fmtAge(n.timestamp)}</span>
                      <Badge status={n.severity === "warning" ? "warn" : n.severity === "error" ? "failed" : "ok"} />
                      <span style={{ color: C.text }}>{n.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
