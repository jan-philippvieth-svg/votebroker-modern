import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, ShieldCheck, Activity, SlidersHorizontal } from "lucide-react";
import type { AuthSession, CopilotActivity, CopilotVoteRow } from "../api";
import { fetchCopilotActivity, updateUserSettings } from "../api";
import { createTranslator, type Locale, type TranslationKey } from "../i18n";

// ── Light-mode design — matches Dashboard/Community tabs ──────────────────────

const C = {
  pageBg:  "#f4f7f8",
  card:    "#ffffff",
  inner:   "#f0f5f7",
  inner2:  "#e4ecf0",
  text:    "#17202a",
  muted:   "#4b6070",
  faint:   "#8fa4b0",
  dim:     "#607078",
  border:  "#dde8ed",
  border2: "#c5d3da",
  // Semantic tokens (see UserDashboard.tsx — fixed meanings, do not repurpose):
  ok:      "#16a34a",   // 🟢 realized / success (broadcast votes)
  warn:    "#d97706",   // 🟠 pending / open / waiting
  err:     "#dc2626",   // 🔴 cost / error / limits (blocked, VP floor)
  info:    "#2563eb",   // 🔵 action / operative metric (VP curve, controls)
  purple:  "#7c3aed",   // 🟣 aggregate / statistic
};

const SHADOW = "0 2px 8px rgba(17,37,45,0.06), 0 1px 3px rgba(17,37,45,0.04)";

const card: React.CSSProperties = {
  background: C.card, border: `1px solid ${C.border}`, borderRadius: "14px",
  boxShadow: SHADOW, padding: "1.25rem 1.5rem",
};

const sectionTitle: React.CSSProperties = {
  alignItems: "center", color: C.dim, display: "flex", fontSize: "0.72rem",
  fontWeight: 700, gap: "0.45rem", letterSpacing: "0.06em",
  margin: "0 0 0.85rem", textTransform: "uppercase",
};

const badge = (color: string): React.CSSProperties => ({
  background: color + "18", border: `1px solid ${color}45`, borderRadius: "6px",
  color, fontSize: "0.66rem", fontWeight: 700, padding: "0.12rem 0.5rem", whiteSpace: "nowrap",
});

const pct = (bps: number | null | undefined): string =>
  bps == null ? "–" : `${(bps / 100).toLocaleString("de-DE", { maximumFractionDigits: 1 })} %`;

const SKIP_LABELS: Record<string, TranslationKey> = {
  skip_score:         "cptSkipScore",
  skip_no_posts:      "cptSkipNoPosts",
  skip_already_voted: "cptSkipAlreadyVoted",
  skip_budget:        "cptSkipBudget",
};

// ── VP curve (7 days) — single blue series + red dashed floor line ───────────

function VpChart({ series, floorBps, locale, timezone, t }: {
  series: Array<{ runAt: string; vpBps: number }>;
  floorBps: number;
  locale: Locale;
  timezone?: string;
  t: (k: TranslationKey) => string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const W = 720, H = 150, PAD_L = 44, PAD_R = 14, PAD_T = 10, PAD_B = 22;

  const pts = useMemo(() => series.map(p => ({ tMs: Date.parse(p.runAt + (p.runAt.endsWith("Z") ? "" : "Z")), vp: p.vpBps })), [series]);

  if (pts.length < 2) {
    return <p style={{ color: C.faint, fontSize: "0.8rem", margin: 0 }}>{t("cptVpNoData")}</p>;
  }

  const t0 = pts[0].tMs, t1 = pts[pts.length - 1].tMs;
  const vpMin = Math.min(floorBps - 500, ...pts.map(p => p.vp));
  const vpMax = 10_000;
  const x = (ms: number) => PAD_L + ((ms - t0) / Math.max(1, t1 - t0)) * (W - PAD_L - PAD_R);
  const y = (vp: number) => PAD_T + (1 - (vp - vpMin) / (vpMax - vpMin)) * (H - PAD_T - PAD_B);

  const line = pts.map(p => `${x(p.tMs).toFixed(1)},${y(p.vp).toFixed(1)}`).join(" ");
  const hov  = hoverIdx !== null ? pts[hoverIdx] : null;

  const fmtDay  = (ms: number) => new Date(ms).toLocaleDateString(locale, { day: "2-digit", month: "2-digit", timeZone: timezone });
  const fmtTime = (ms: number) => new Date(ms).toLocaleString(locale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: timezone });

  // Nearest point by x — hit target is the whole plot, not the 2px line.
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relMs = t0 + ((e.clientX - rect.left) / rect.width * W - PAD_L) / (W - PAD_L - PAD_R) * (t1 - t0);
    let best = 0, bestD = Infinity;
    pts.forEach((p, i) => { const d = Math.abs(p.tMs - relMs); if (d < bestD) { bestD = d; best = i; } });
    setHoverIdx(best);
  };

  const tipPct = hov ? Math.min(88, Math.max(12, ((x(hov.tMs) - PAD_L) / (W - PAD_L - PAD_R)) * 100)) : 50;

  return (
    <div style={{ position: "relative", userSelect: "none" }}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none"
        style={{ width: "100%", height: "150px", display: "block" }}
        onMouseMove={onMove} onMouseLeave={() => setHoverIdx(null)}>
        {/* Recessive grid: 100 % and floor reference */}
        <line x1={PAD_L} y1={y(10_000)} x2={W - PAD_R} y2={y(10_000)} stroke={C.border} strokeWidth="1"/>
        <text x={PAD_L - 6} y={y(10_000) + 3} textAnchor="end" fontSize="9" fill={C.faint}>100 %</text>
        <line x1={PAD_L} y1={y(floorBps)} x2={W - PAD_R} y2={y(floorBps)}
          stroke={C.err} strokeWidth="1" strokeDasharray="4 3" opacity="0.65"/>
        <text x={PAD_L - 6} y={y(floorBps) + 3} textAnchor="end" fontSize="9" fill={C.err}>{pct(floorBps)}</text>

        {/* Day ticks: first / middle / last */}
        {[t0, (t0 + t1) / 2, t1].map((ms, i) => (
          <text key={i} x={x(ms)} y={H - 6} fontSize="9" fill={C.faint}
            textAnchor={i === 0 ? "start" : i === 2 ? "end" : "middle"}>{fmtDay(ms)}</text>
        ))}

        {/* VP series — operative metric, 🔵 info */}
        <polyline points={line} fill="none" stroke={C.info} strokeWidth="2"
          strokeLinejoin="round" strokeLinecap="round" style={{ pointerEvents: "none" }}/>

        {/* Direct label: current VP at the right end */}
        <text x={W - PAD_R} y={Math.max(12, y(pts[pts.length - 1].vp) - 6)} textAnchor="end"
          fontSize="10" fontWeight="700" fill={C.text}>{pct(pts[pts.length - 1].vp)}</text>

        {hov && (
          <g style={{ pointerEvents: "none" }}>
            <line x1={x(hov.tMs)} y1={PAD_T} x2={x(hov.tMs)} y2={H - PAD_B} stroke={C.border2} strokeWidth="1"/>
            <circle cx={x(hov.tMs)} cy={y(hov.vp)} r="4" fill={C.info} stroke="#fff" strokeWidth="1.5"/>
          </g>
        )}
      </svg>

      {hov && (
        <div style={{
          position: "absolute", left: `${tipPct}%`, top: "-8px", transform: "translate(-50%, -100%)",
          background: "#1e293b", borderRadius: "10px", padding: "0.4rem 0.7rem",
          pointerEvents: "none", zIndex: 10, whiteSpace: "nowrap",
          fontSize: "0.7rem", color: "#e2e8f0", lineHeight: 1.55,
          boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
        }}>
          <div style={{ fontWeight: 700 }}>{pct(hov.vp)}</div>
          <div style={{ color: "#94a3b8" }}>{fmtTime(hov.tMs)}</div>
        </div>
      )}

      {/* Legend for the reference line — the single series is named by the card title */}
      <div style={{ alignItems: "center", color: C.muted, display: "flex", fontSize: "0.7rem", gap: "0.4rem", marginTop: "0.35rem" }}>
        <span style={{ borderTop: `2px dashed ${C.err}`, display: "inline-block", width: "18px" }}/>
        {t("cptVpFloorLine")} {pct(floorBps)}
      </div>
    </div>
  );
}

// ── Vote row ──────────────────────────────────────────────────────────────────

function VoteRow({ v, locale, timezone, t }: {
  v: CopilotVoteRow; locale: Locale; timezone?: string; t: (k: TranslationKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const status = v.status === "broadcast"
    ? { color: C.ok,   label: t("cptBroadcast") }
    : v.status === "blocked"
    ? { color: C.err,  label: t("cptBlocked") }
    : { color: C.warn, label: t("cptPendingStatus") };
  const when = v.executedAt ?? v.runAt;
  const time = new Date(when + (when.endsWith("Z") ? "" : "Z"))
    .toLocaleString(locale, { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: timezone });

  return (
    <div style={{ borderTop: `1px solid ${C.border}`, padding: "0.6rem 0" }}>
      <div style={{ alignItems: "baseline", display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
        <span style={{ color: C.faint, fontSize: "0.72rem", fontVariantNumeric: "tabular-nums", minWidth: "72px" }}>{time}</span>
        <span style={{ color: status.color, fontSize: "0.72rem", fontWeight: 700, minWidth: "88px" }}>{status.label}</span>
        <a href={`https://steemit.com/@${v.author}/${v.permlink}`} target="_blank" rel="noreferrer"
          style={{ color: C.info, fontSize: "0.82rem", fontWeight: 600, textDecoration: "none" }}>
          @{v.author}
        </a>
        <span style={{ color: C.muted, flex: 1, fontSize: "0.8rem", minWidth: "140px",
          overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {v.title ?? v.permlink}
        </span>
        {v.snipe  && <span style={badge(C.info)}>{`CoPilot · ${t("cptSnipeBadge")}`}</span>}
        {v.pinned && !v.snipe && <span style={badge(C.warn)}>{t("cptPinBadge")}</span>}
        {v.weightBps != null && (
          <span style={{ color: C.text, fontSize: "0.8rem", fontVariantNumeric: "tabular-nums", fontWeight: 700 }}>
            {pct(v.weightBps)}
          </span>
        )}
        {(v.reasons.length > 0 || v.error || v.v4Score != null) && (
          <button type="button" onClick={() => setOpen(o => !o)}
            style={{ background: "none", border: "none", color: C.info, cursor: "pointer",
              fontSize: "0.72rem", fontWeight: 600, padding: 0 }}>
            {t("cptWhy")} {open ? "▴" : "▾"}
          </button>
        )}
      </div>
      {open && (
        <div style={{ background: C.inner, borderRadius: "8px", color: C.muted,
          fontSize: "0.76rem", lineHeight: 1.55, margin: "0.45rem 0 0.1rem", padding: "0.55rem 0.8rem" }}>
          {v.v4Score != null && (
            <div style={{ color: C.text, fontWeight: 600 }}>{t("cptQuality")}: {v.v4Score.toFixed(1)} / 100</div>
          )}
          {v.reasons.map((r, i) => <div key={i}>• {r}</div>)}
          {v.error && <div style={{ color: C.err }}>• {v.error}</div>}
        </div>
      )}
    </div>
  );
}

// ── Caps editor — the frame the user sets ─────────────────────────────────────

function CapsEditor({ session, activity, onSaved, t }: {
  session: AuthSession;
  activity: CopilotActivity;
  onSaved: () => void;
  t: (k: TranslationKey) => string;
}) {
  const { caps } = activity;
  const [weightPct, setWeightPct] = useState(String(caps.maxWeightBps / 100));
  const [floorPct,  setFloorPct]  = useState(String(caps.vpFloorBps / 100));
  const [saving,    setSaving]    = useState(false);
  const [msg,       setMsg]       = useState<"saved" | "error" | null>(null);

  const lim = caps.limits;
  const wNum = Number(weightPct.replace(",", "."));
  const fNum = Number(floorPct.replace(",", "."));
  const wValid = Number.isFinite(wNum) && wNum * 100 >= lim.minWeightBps && wNum * 100 <= lim.maxWeightBps;
  const fValid = Number.isFinite(fNum) && fNum * 100 >= lim.minFloorBps  && fNum * 100 <= lim.maxFloorBps;

  const save = (reset: boolean) => {
    if (saving || (!reset && (!wValid || !fValid))) return;
    setSaving(true); setMsg(null);
    updateUserSettings(session.token, reset
      ? { copilotMaxWeightBps: null, copilotVpFloorBps: null }
      : { copilotMaxWeightBps: Math.round(wNum * 100), copilotVpFloorBps: Math.round(fNum * 100) })
      .then(() => { setMsg("saved"); onSaved(); })
      .catch(() => setMsg("error"))
      .finally(() => setSaving(false));
  };

  const inputStyle = (valid: boolean): React.CSSProperties => ({
    background: C.card, border: `1px solid ${valid ? C.border2 : C.err}`, borderRadius: "8px",
    color: C.text, fontSize: "0.85rem", fontVariantNumeric: "tabular-nums",
    padding: "0.4rem 0.6rem", width: "84px",
  });

  const resumeBps = Math.min((fValid ? Math.round(fNum * 100) : caps.vpFloorBps) + 300, 10_000);

  return (
    <div>
      <p style={{ color: C.muted, fontSize: "0.8rem", lineHeight: 1.5, margin: "0 0 0.9rem" }}>{t("cptCapsIntro")}</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "1.5rem" }}>
        <label style={{ color: C.muted, display: "block", fontSize: "0.75rem", fontWeight: 600 }}>
          {t("cptMaxWeightLabel")}
          <div style={{ alignItems: "center", display: "flex", gap: "0.4rem", marginTop: "0.3rem" }}>
            <input value={weightPct} onChange={e => { setWeightPct(e.target.value); setMsg(null); }}
              inputMode="decimal" style={inputStyle(wValid)}/>
            <span style={{ color: C.text }}>%</span>
          </div>
          <span style={{ color: C.faint, fontSize: "0.68rem", fontWeight: 400 }}>
            {t("cptCapsRange")}: {pct(lim.minWeightBps)} – {pct(lim.maxWeightBps)}
          </span>
        </label>
        <label style={{ color: C.muted, display: "block", fontSize: "0.75rem", fontWeight: 600 }}>
          {t("cptVpFloorLabel")}
          <div style={{ alignItems: "center", display: "flex", gap: "0.4rem", marginTop: "0.3rem" }}>
            <input value={floorPct} onChange={e => { setFloorPct(e.target.value); setMsg(null); }}
              inputMode="decimal" style={inputStyle(fValid)}/>
            <span style={{ color: C.text }}>%</span>
          </div>
          <span style={{ color: C.faint, fontSize: "0.68rem", fontWeight: 400 }}>
            {t("cptCapsRange")}: {pct(lim.minFloorBps)} – {pct(lim.maxFloorBps)} · {t("cptVpResumeInfo")} {pct(resumeBps)}
          </span>
        </label>
      </div>
      <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.75rem", marginTop: "1rem" }}>
        <button type="button" onClick={() => save(false)} disabled={saving || !wValid || !fValid}
          style={{ background: C.info, border: "none", borderRadius: "8px", color: "#fff",
            cursor: saving ? "wait" : "pointer", fontSize: "0.8rem", fontWeight: 700,
            opacity: !wValid || !fValid ? 0.5 : 1, padding: "0.45rem 1rem" }}>
          {t("cptSaveCaps")}
        </button>
        {caps.custom && (
          <button type="button" onClick={() => save(true)} disabled={saving}
            style={{ background: "none", border: `1px solid ${C.border2}`, borderRadius: "8px",
              color: C.muted, cursor: saving ? "wait" : "pointer", fontSize: "0.8rem", padding: "0.45rem 1rem" }}>
            {t("cptResetCaps")}
          </button>
        )}
        {msg === "saved" && <span style={{ color: C.ok,  fontSize: "0.78rem", fontWeight: 600 }}>{t("cptCapsSaved")}</span>}
        {msg === "error" && <span style={{ color: C.err, fontSize: "0.78rem", fontWeight: 600 }}>{t("cptCapsError")}</span>}
      </div>
      <p style={{ color: C.faint, fontSize: "0.72rem", lineHeight: 1.5, margin: "0.9rem 0 0" }}>{t("cptPinnedNote")}</p>
    </div>
  );
}

// ── Main view ─────────────────────────────────────────────────────────────────

export function CopilotView({ session, locale, timezone, onTabChange }: {
  session: AuthSession;
  locale: Locale;
  timezone?: string;
  onTabChange: (tab: "dna" | "dashboard" | "community" | "billing") => void;
}) {
  const t = useMemo(() => createTranslator(locale), [locale]);
  const [activity, setActivity] = useState<CopilotActivity | null>(null);
  const [error,    setError]    = useState(false);
  const [saving,   setSaving]   = useState(false);

  const load = useCallback(() => {
    fetchCopilotActivity(session.token)
      .then(a => { setActivity(a); setError(false); })
      .catch(() => setError(true));
  }, [session.token]);

  useEffect(() => {
    load();
    // Refresh when the user returns to the app — the job runs every 30 min,
    // a poll would mostly refetch identical data.
    const onVis = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [load]);

  const patchToggle = (field: "copilotEnabled" | "copilotAutonomy", next: boolean) => {
    if (saving || !activity) return;
    if (field === "copilotAutonomy" && next && !window.confirm(t("copilotAutonomyConfirm"))) return;
    setSaving(true);
    updateUserSettings(session.token, { [field]: next })
      .then(() => load())
      .catch(() => {})
      .finally(() => setSaving(false));
  };

  const switchStyle = (checked: boolean, small = false): React.CSSProperties => ({
    background: checked ? C.info : C.inner2,
    border: `1px solid ${checked ? C.info : C.border2}`,
    borderRadius: "999px", cursor: saving ? "wait" : "pointer", flexShrink: 0,
    height: small ? "22px" : "28px", padding: "2px", position: "relative",
    transition: "background 0.15s ease", width: small ? "42px" : "52px",
  });
  const knobStyle = (checked: boolean, small = false): React.CSSProperties => ({
    background: "#fff", borderRadius: "50%", boxShadow: "0 1px 3px rgba(17,37,45,0.25)",
    display: "block", height: small ? "16px" : "22px",
    transform: checked ? `translateX(${small ? 20 : 24}px)` : "translateX(0)",
    transition: "transform 0.15s ease", width: small ? "16px" : "22px",
  });

  if (error) {
    return (
      <main style={{ background: C.pageBg, minHeight: "60vh", padding: "1.5rem" }}>
        <div style={card}><p style={{ color: C.err, fontSize: "0.85rem", margin: 0 }}>{t("cptLoadError")}</p></div>
      </main>
    );
  }
  if (!activity) {
    return <main style={{ background: C.pageBg, minHeight: "60vh", padding: "1.5rem" }}/>;
  }

  const { settings, caps, votes, skips, vpSeries, vpCooldown } = activity;
  const on   = settings.copilotEnabled;
  const auto = settings.copilotAutonomy;
  const broadcastCount = votes.filter(v => v.status === "broadcast").length;
  const blockedCount   = votes.filter(v => v.status === "blocked").length;

  return (
    <main style={{ background: C.pageBg, display: "flex", flexDirection: "column",
      gap: "1.25rem", padding: "1.5rem", minHeight: "60vh" }}>

      {/* Status + switches */}
      <div style={{ ...card, alignItems: "center", display: "flex", gap: "1rem" }}>
        <Bot size={28} color={on ? C.info : C.faint} strokeWidth={1.5} style={{ flexShrink: 0 }}/>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.55rem" }}>
            <span style={{ color: C.text, fontSize: "1rem", fontWeight: 700 }}>{t("copilotTitle")}</span>
            <span style={{ color: on ? C.info : C.faint, fontSize: "0.78rem", fontWeight: 700 }}>
              {on ? t("copilotStatusOn") : t("copilotStatusOff")}
            </span>
            {on && !auto && <span style={badge(C.warn)}>{t("copilotBadgeShadow")}</span>}
            {on && auto  && <span style={badge(C.info)}>{t("copilotBadgeAuto")}</span>}
            {caps.custom
              ? <span style={badge(C.purple)}>{t("cptCapsCustomBadge")}</span>
              : <span style={badge(C.faint)}>{t("cptCapsDefaultBadge")}</span>}
          </div>
          <p style={{ color: C.muted, fontSize: "0.8rem", lineHeight: 1.5, margin: "0.3rem 0 0" }}>{t("cptIntro")}</p>
          {on && (
            <div style={{ alignItems: "center", display: "flex", gap: "0.6rem", marginTop: "0.6rem" }}>
              <button type="button" role="switch" aria-checked={auto} aria-label={t("copilotAutonomyLabel")}
                onClick={() => patchToggle("copilotAutonomy", !auto)} disabled={saving}
                style={switchStyle(auto, true)}>
                <span style={knobStyle(auto, true)}/>
              </button>
              <span style={{ color: auto ? C.info : C.muted, fontSize: "0.78rem", fontWeight: auto ? 700 : 500 }}>
                {t("copilotAutonomyLabel")}
              </span>
            </div>
          )}
          {on && !settings.hasAutoVoteConsent && (
            <p style={{ color: C.warn, fontSize: "0.75rem", margin: "0.35rem 0 0" }}>
              {t("copilotConsentHint")}{" "}
              <button type="button" onClick={() => onTabChange("billing")}
                style={{ background: "none", border: "none", color: C.info, cursor: "pointer",
                  fontSize: "0.75rem", fontWeight: 700, padding: 0, textDecoration: "underline" }}>
                {t("copilotConsentBtn")}
              </button>
            </p>
          )}
          {vpCooldown && (
            <p style={{ color: C.warn, fontSize: "0.75rem", fontWeight: 600, margin: "0.35rem 0 0" }}>
              {t("cptCooldownNote")} {pct(caps.vpResumeBps)}.
            </p>
          )}
        </div>
        <button type="button" role="switch" aria-checked={on} aria-label={t("copilotTitle")}
          onClick={() => patchToggle("copilotEnabled", !on)} disabled={saving}
          style={switchStyle(on)}>
          <span style={knobStyle(on)}/>
        </button>
      </div>

      {/* Last 24h */}
      <div style={card}>
        <h3 style={sectionTitle}><Activity size={14}/>{t("cptTodayTitle")}</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "1.25rem", marginBottom: votes.length ? "0.5rem" : 0 }}>
          <span style={{ color: C.ok, fontSize: "0.85rem", fontWeight: 700 }}>
            {broadcastCount} {t("cptBroadcast")}
          </span>
          {blockedCount > 0 && (
            <span style={{ color: C.err, fontSize: "0.85rem", fontWeight: 700 }}>
              {blockedCount} {t("cptBlocked")}
            </span>
          )}
        </div>
        {votes.length === 0
          ? <p style={{ color: C.faint, fontSize: "0.8rem", margin: 0 }}>{t("cptNoVotes")}</p>
          : votes.map(v => <VoteRow key={v.id} v={v} locale={locale} timezone={timezone} t={t}/>)}
        {skips.length > 0 && (
          <p style={{ borderTop: `1px solid ${C.border}`, color: C.faint, fontSize: "0.72rem",
            lineHeight: 1.5, margin: "0.75rem 0 0", paddingTop: "0.6rem" }}>
            {t("cptSkipsTitle")}: {skips.map(s => {
              const key = SKIP_LABELS[s.decision];
              return `${s.n}× ${key ? t(key) : s.decision}`;
            }).join(" · ")}
          </p>
        )}
      </div>

      {/* VP curve */}
      <div style={card}>
        <h3 style={sectionTitle}><ShieldCheck size={14}/>{t("cptVpTitle")}</h3>
        <VpChart series={vpSeries} floorBps={caps.vpFloorBps} locale={locale} timezone={timezone} t={t}/>
      </div>

      {/* The frame */}
      <div style={card}>
        <h3 style={sectionTitle}><SlidersHorizontal size={14}/>{t("cptCapsTitle")}</h3>
        <CapsEditor session={session} activity={activity} onSaved={load} t={t}/>
      </div>
    </main>
  );
}
