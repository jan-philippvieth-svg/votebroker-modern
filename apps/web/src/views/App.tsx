// ── Steem Keychain type declaration ──────────────────────────────────────────
type KeychainResponse = { success: boolean; result?: string; error?: string; message?: string; publicKey?: string };
type KeychainBroadcastResponse = { success: boolean; result?: { id: string }; error?: string; message?: string };

declare global {
  interface Window {
    steem_keychain?: {
      requestHandshake: (callback: () => void) => void;
      requestBroadcast: (
        username: string,
        operations: unknown[],
        authority: "Posting" | "Active",
        callback: (response: KeychainBroadcastResponse) => void
      ) => void;
      requestAddAccountAuthority: (
        username: string,
        authorizedUsername: string,
        role: "Posting" | "Active" | "Memo",
        weight: number,
        callback: (response: KeychainResponse) => void
      ) => void;
      requestSignBuffer: (
        username: string | null,
        message: string,
        method: "Posting" | "Active" | "Memo",
        callback: (response: KeychainResponse) => void,
        rpc?: string | null,
        title?: string | null
      ) => void;
    };
  }
}

import { AdminDashboard, isAdmin } from "./AdminDashboard";
import { UserDashboard, type RecentVote } from "./UserDashboard";
import { CopilotView } from "./CopilotView";
import {
  AlertTriangle,
  ShieldCheck,
} from "lucide-react";
import React, { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  checkPostingAuthority,
  completeSteemConnectCallback,
  executeVote,
  getAccountSnapshot,
  getAuthorityGrantUrl,
  getCommunityOverview,
  getConsentCatalog,
  getConsentState,
  checkSessionValid,
  DEFAULT_CONSTRAINTS,
  generateVotePlan,
  getCurationDna,
  getPersistedStrategy,
  getVoteOpportunities,
  getSteemConnectUrl,
  getKeychainChallenge,
  verifyKeychainLogin,
  persistStrategy,
  readSteemConnectCallback,
  voteErrorMessage,
  type ConstraintReport,
  type VotePlanEntry,
  type VotePlanResponse,
  type VoteSource,
  VoteBroadcastError,
  grantConsent,
  quoteVote,
  revokeConsent,
  signOut,
  type AuthSession,
  type CommunityPoolOverview,
  type WhaleSignalsData,
  type WhaleSignalEntry,
  fetchWhaleSignals,
  type AuthorIntelligenceData,
  fetchAuthorIntelligence,
  type OpportunitiesData,
  fetchTopOpportunities,
  type ConsentRecord,
  type ConsentState,
  type ConsentType,
  type CurationProfile,
  type PostOpportunity,
  type SteemAccountSnapshot,
  type VotePlanConstraints,
  type VoteExecutionResponse,
  type VoteQuoteResponse,
  fetchCurationConstants,
  type CurationConstants,
  fetchUserSettings,
  updateUserSettings,
} from "../api";
import { createTranslator, locales, type Locale, type TranslationKey } from "../i18n";
import {
  type StrategyCategory,
  type StrategyRule,
  categoryLabel,
  categoryColor,
  dnaEmoji,
  computeDynamicWeights,
  generateStrategyFromProfile,
} from "./strategyTypes";
import {
  ConsentPanel,
  AuthBar,
  TimezoneSettings,
  AuthorityPanel,
} from "./SettingsView";
import {
  WhaleSignalSection,
  AuthorIntelligenceSection,
} from "./CommunityView";
import {
  type VoteBatchResult,
} from "./VotePlanView";
import { CurationDnaPanel } from "./DnaView";
import { OpportunitiesView } from "./OpportunitiesView";

export function App() {
  const [locale, setLocale] = useState<Locale>(() => (window.localStorage.getItem("votebroker.locale") as Locale | null) ?? "de");
  const [timezone, setTimezoneRaw] = useState<string>(() => {
    const stored = window.localStorage.getItem("votebroker.timezone");
    if (stored) return stored;
    // First visit: detect browser timezone and persist it immediately so that
    // the login sync loop can push it to the server.
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    window.localStorage.setItem("votebroker.timezone", detected);
    return detected;
  });
  const setTimezone = (tz: string, token?: string) => {
    window.localStorage.setItem("votebroker.timezone", tz);
    setTimezoneRaw(tz);
    const tok = token ?? session?.token;
    if (tok) updateUserSettings(tok, { timezone: tz }).catch(() => {/* ignore — localStorage is source of truth */});
  };
  const [session, setSession] = useState<AuthSession | null>(() => {
    const raw = window.localStorage.getItem("votebroker.session");
    return raw ? JSON.parse(raw) as AuthSession : null;
  });
  const [username, setUsername] = useState("demo");
  const [postUrl, setPostUrl] = useState("");
  const [author, setAuthor] = useState("authorname");
  const [permlink, setPermlink] = useState("example-post");
  const [urlParseError, setUrlParseError] = useState<string | null>(null);
  const [desiredVoteUsd, setDesiredVoteUsd] = useState(2.5);
  const [timingMode, setTimingMode] = useState<"auto" | "manual">("auto");
  const [voteDelayMinutes, setVoteDelayMinutes] = useState(15);
  const [plannedVotesToday, setPlannedVotesToday] = useState(10);
  const [targetVotingPowerPct, setTargetVotingPowerPct] = useState(80);
  const [result, setResult] = useState<VoteQuoteResponse | null>(null);
  const [execution, setExecution] = useState<VoteExecutionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [executionError, setExecutionError] = useState<{ message: string; code: string; hint?: string } | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [consentCatalog, setConsentCatalog] = useState<ConsentRecord[]>([]);
  const [consentState, setConsentState] = useState<ConsentState | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [communityOverview, setCommunityOverview] = useState<CommunityPoolOverview | null>(null);
  const [communityError, setCommunityError] = useState<string | null>(null);
  const [whaleSignals, setWhaleSignals] = useState<WhaleSignalsData | null>(null);
  const [whaleSignalsLoading, setWhaleSignalsLoading] = useState(false);
  const [authorIntelligence, setAuthorIntelligence] = useState<AuthorIntelligenceData | null>(null);
  const [authorIntelligenceLoading, setAuthorIntelligenceLoading] = useState(false);
  const [topOpportunities, setTopOpportunities] = useState<OpportunitiesData | null>(null);
  const [topOpportunitiesLoading, setTopOpportunitiesLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [consentLoading, setConsentLoading] = useState<ConsentType | null>(null);
  const [hasAuthority, setHasAuthority] = useState<boolean | null>(null);
  const [authorityGrantUrl, setAuthorityGrantUrl] = useState("");
  const [keychainAvailable, setKeychainAvailable] = useState<boolean | null>(null);
  const [keychainUsername, setKeychainUsername] = useState("");
  const [accountSnapshot, setAccountSnapshot] = useState<SteemAccountSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [curationProfile, setCurationProfile] = useState<CurationProfile | null>(null);
  const [curationLoading, setCurationLoading] = useState(false);
  const [curationError, setCurationError] = useState<string | null>(null);
  const [opportunities, setOpportunities] = useState<PostOpportunity[] | null>(null);
  const [opportunitiesMeta, setOpportunitiesMeta] = useState<import("../api").OpportunitiesMeta | null>(null);
  const [opportunitiesLoading, setOpportunitiesLoading] = useState(false);
  const [opportunitiesError, setOpportunitiesError] = useState<string | null>(null);
  // Background auto-poll state
  const [pendingOpportunities, setPendingOpportunities] = useState<PostOpportunity[]>([]);
  const [lastScannedAt, setLastScannedAt] = useState<Date | null>(null);
  const autoScanRunningRef = useRef(false);
  const opportunitiesRef = useRef<PostOpportunity[] | null>(null); // always current, safe in intervals
  const backgroundPollRef = useRef<() => Promise<void>>(); // always points to latest closure
  const loadOpportunitiesRef = useRef<() => Promise<void>>(); // latest loadOpportunities closure (for event handlers)
  // Keys of posts voted successfully this session — prevents server re-scan from un-doing local state
  const recentlyVotedKeysRef = useRef<Set<string>>(new Set());
  const [votePlan, setVotePlan] = useState<VotePlanResponse | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [recentVotes, setRecentVotes] = useState<RecentVote[]>([]);
  const [voteExecutionCount, setVoteExecutionCount] = useState(0); // uncapped, increments per vote
  const [snapshotRefreshedAt, setSnapshotRefreshedAt] = useState<Date | null>(null);
  const [strategyRules, setStrategyRules] = useState<StrategyRule[] | null>(() => {
    try {
      const saved = window.localStorage.getItem("votebroker.strategy");
      return saved ? JSON.parse(saved) as StrategyRule[] : null;
    } catch { return null; }
  });
  // Prevents debounce-save from overwriting API data before hydration completes
  const [strategyHydrated, setStrategyHydrated] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [curationConstants, setCurationConstants] = useState<CurationConstants | null>(null);
  const [activeTab, setActiveTab] = useState<"dna" | "dashboard" | "copilot" | "community" | "opportunities" | "billing" | "admin">("dna");
  const t = createTranslator(locale);

  // Keep refs in sync every render so interval callbacks always see fresh state
  opportunitiesRef.current = opportunities;
  // backgroundPollRef updated after its declaration (hoisted) — see below


  useEffect(() => {
    getConsentCatalog()
      .then(setConsentCatalog)
      .catch((err) => setConsentError(err instanceof Error ? err.message : "Consent catalog could not be loaded"));
  }, []);

  useEffect(() => {
    fetchCurationConstants().then(setCurationConstants).catch(() => { /* non-critical */ });
  }, []);

  // ── Steem Keychain detection (once on mount) ────────────────────────────
  useEffect(() => {
    const kc = window.steem_keychain;
    // Require requestBroadcast to exist — filters out outdated versions (steempro pattern)
    if (!kc || typeof kc !== "object" || typeof kc.requestBroadcast !== "function") {
      setKeychainAvailable(false);
      return;
    }
    const timeout = setTimeout(() => setKeychainAvailable(false), 2000);
    kc.requestHandshake(() => {
      clearTimeout(timeout);
      setKeychainAvailable(true);
    });
  }, []);

  // Validate stored session against the server on startup
  useEffect(() => {
    if (!session) return;
    checkSessionValid(session.token).then(valid => {
      if (!valid) {
        setSessionExpired(true);
        setSession(null);
        window.localStorage.removeItem("votebroker.session");
      }
    });
  }, []);

  useEffect(() => {
    if (!session) {
      setConsentState(null);
      setHasAuthority(null);
      setAuthorityGrantUrl("");
      return;
    }

    getConsentState(session.token)
      .then(setConsentState)
      .catch((err) => setConsentError(err instanceof Error ? err.message : "Consent state could not be loaded"));

    setHasAuthority(null);
    checkPostingAuthority(session.user.username)
      .then(setHasAuthority)
      .catch(() => setHasAuthority(false));

    getAuthorityGrantUrl()
      .then(setAuthorityGrantUrl)
      .catch(() => {});

    setSnapshotLoading(true);
    setAccountSnapshot(null);
    getAccountSnapshot(session.user.username)
      .then((snap) => { setAccountSnapshot(snap); setUsername(snap.username); })
      .catch(() => {})
      .finally(() => setSnapshotLoading(false));

    setCurationLoading(true);
    setCurationProfile(null);
    setCurationError(null);
    getCurationDna(session.user.username, 500, session.token)
      .then(setCurationProfile)
      .catch((err) => setCurationError(err instanceof Error ? err.message : "Vote-DNA konnte nicht geladen werden."))
      .finally(() => setCurationLoading(false));
  }, [session]);

  useEffect(() => {
    getCommunityOverview(username)
      .then((overview) => { setCommunityOverview(overview); setCommunityError(null); })
      .catch((err) => setCommunityError(err instanceof Error ? err.message : "Community pool could not be loaded"));
  }, [username]);

  // Lazy-load community discovery + whale signals when community tab opens
  useEffect(() => {
    if (activeTab !== "community" || !session) return;
    if (!whaleSignals && !whaleSignalsLoading) {
      setWhaleSignalsLoading(true);
      fetchWhaleSignals(session.token)
        .then(setWhaleSignals)
        .catch(() => setWhaleSignals(null))
        .finally(() => setWhaleSignalsLoading(false));
    }
    if (!authorIntelligence && !authorIntelligenceLoading) {
      setAuthorIntelligenceLoading(true);
      fetchAuthorIntelligence(session.token)
        .then(setAuthorIntelligence)
        .catch(() => setAuthorIntelligence(null))
        .finally(() => setAuthorIntelligenceLoading(false));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, session]);

  // Lazy-load top-opportunities when Opportunities tab opens
  useEffect(() => {
    if (activeTab !== "opportunities" || !session) return;
    if (!topOpportunities && !topOpportunitiesLoading) {
      setTopOpportunitiesLoading(true);
      fetchTopOpportunities(session.token)
        .then(setTopOpportunities)
        .catch(() => setTopOpportunities(null))
        .finally(() => setTopOpportunitiesLoading(false));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, session]);

  useEffect(() => {
    const callback = readSteemConnectCallback();
    if (!callback) {
      return;
    }

    setAuthLoading(true);
    completeSteemConnectCallback(callback)
      .then((nextSession) => {
        setSession(nextSession);
        setUsername(nextSession.user.username);
        window.localStorage.setItem("votebroker.session", JSON.stringify(nextSession));
        window.history.replaceState({}, document.title, window.location.pathname);
      })
      .catch((err) => setAuthError(err instanceof Error ? err.message : "Login failed"))
      .finally(() => setAuthLoading(false));
  }, []);

  // On login: sync timezone from server (server is authoritative across devices).
  // If no server setting exists yet, push the local value to server.
  useEffect(() => {
    if (!session) return;
    fetchUserSettings(session.token).then(s => {
      const serverTz = s.timezone;
      const localTz  = window.localStorage.getItem("votebroker.timezone");
      if (localTz && localTz !== serverTz) {
        // Local setting differs from server → push local to server (user may have changed it offline)
        updateUserSettings(session.token, { timezone: localTz }).catch(() => {});
      } else {
        // No local or matches server → adopt server value (handles cross-device scenario)
        window.localStorage.setItem("votebroker.timezone", serverTz);
        setTimezoneRaw(serverTz);
      }
    }).catch(() => {/* non-fatal — localStorage stays active */});
  }, [session?.token]);

  // Step 1: On login, load strategy from API (authoritative source)
  // Sets hydrated=true when done so debounce-save knows it's safe to write
  useEffect(() => {
    if (!session) {
      setStrategyHydrated(false);
      return;
    }
    setStrategyHydrated(false);
    getPersistedStrategy(session.token)
      .then(rules => {
        if (rules && rules.length > 0) {
          // API data is newer/authoritative → overwrite localStorage
          setStrategyRules(rules as StrategyRule[]);
          window.localStorage.setItem("votebroker.strategy", JSON.stringify(rules));
        }
        // If API returns null, keep local state (first use or cleared)
      })
      .catch(() => {})
      .finally(() => setStrategyHydrated(true));
  }, [session?.token]);

  // Step 2: After hydration, debounce-persist user changes to API + localStorage
  useEffect(() => {
    if (!strategyHydrated || strategyRules === null || !session) return;
    window.localStorage.setItem("votebroker.strategy", JSON.stringify(strategyRules));
    const timer = setTimeout(() => {
      persistStrategy(session.token, strategyRules).catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
  }, [strategyRules, strategyHydrated]);

  // Refresh account snapshot (VP, SP, vote value) — called after voting and on a 60s interval
  function refreshSnapshot() {
    if (!session) return;
    setSnapshotLoading(true);
    getAccountSnapshot(session.user.username)
      .then(snap => { setAccountSnapshot(snap); setUsername(snap.username); setSnapshotRefreshedAt(new Date()); })
      .catch(() => {})
      .finally(() => setSnapshotLoading(false));
  }

  function refreshAuthority() {
    if (!session) return;
    setHasAuthority(null);
    checkPostingAuthority(session.user.username)
      .then(setHasAuthority)
      .catch(() => setHasAuthority(false));
  }

  // Immediately refresh snapshot when switching to dashboard tab, then poll every 60s
  useEffect(() => {
    if (!session || activeTab !== "dashboard") return;
    refreshSnapshot(); // immediate fetch on tab switch
    const id = setInterval(refreshSnapshot, 60_000);
    return () => clearInterval(id);
  }, [session?.token, activeTab]);

  // Dashboard: same reliable rescan the DNA tab does — full loadOpportunities() on
  // tab entry when there's no data OR the last scan is stale (>3 min). Mirrors the
  // DNA-tab effect below; the 60s background poll alone is not enough because it
  // pauses on document.hidden and only feeds pendingOpportunities, not the tile.
  useEffect(() => {
    if (!session || activeTab !== "dashboard") return;
    if (!strategyRules || strategyRules.filter(r => r.enabled && r.category !== "ignorieren").length === 0) return;
    const STALE_MS = 3 * 60_000;
    const isStale = !lastScannedAt || (Date.now() - lastScannedAt.getTime()) > STALE_MS;
    if (!opportunitiesLoading && (opportunitiesRef.current === null || isStale)) {
      void loadOpportunities();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, activeTab, strategyRules]);

  // While the dashboard is the active, visible tab, keep "Offene Chancen" live with
  // the SAME full scan as the DNA tab, every 60s — so new chances appear without
  // leaving the dashboard. This is the reliable path (replaces the tile state),
  // unlike the global background poll which only feeds the pending banner.
  useEffect(() => {
    if (!session || activeTab !== "dashboard") return;
    const id = setInterval(() => {
      if (!document.hidden) void loadOpportunitiesRef.current?.();
    }, 60_000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, activeTab]);

  // Background poll: always running while logged in, not tied to active tab.
  // Puts newly-found eligible posts into pendingOpportunities for any tab.
  useEffect(() => {
    if (!session) return;
    const id = setInterval(() => { void backgroundPollRef.current?.(); }, 60_000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token]);

  // Re-scan immediately when the user returns to the app (tab visible / window focus).
  // Uses the same full loadOpportunities() as the DNA tab — not the background poll,
  // which skips on document.hidden and is throttled by browsers in the background.
  // loadOpportunities self-guards via autoScanRunningRef, so a double fire is safe.
  useEffect(() => {
    if (!session) return;
    const onReturn = () => { if (!document.hidden) void loadOpportunitiesRef.current?.(); };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token]);

  // DNA tab entry: full refresh if no data or last scan older than 5 min.
  // Fixes the case where stale data (e.g. "0 eligible") prevented re-scan on return.
  useEffect(() => {
    if (!session || activeTab !== "dna") return;
    const STALE_MS = 5 * 60_000;
    const isStale = !lastScannedAt || (Date.now() - lastScannedAt.getTime()) > STALE_MS;
    if (!opportunitiesLoading && (opportunitiesRef.current === null || isStale)) {
      void loadOpportunities();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, activeTab]);

  const votePercent = useMemo(() => {
    if (!result) return "0.00";
    return (result.quote.voteWeightBps / 100).toFixed(2);
  }, [result]);

  function addAuthorToStrategy(username: string, category: StrategyCategory = "bevorzugt") {
    const clean = username.replace(/^@/, "").toLowerCase().trim();
    if (!clean) return;
    const base = Math.max(5, curationProfile?.powerStable.maxAvgWeightPct ?? 20);
    const dustBps = curationConstants?.categoryDustBps ?? {};
    const floor = (cat: string) => Math.round((dustBps[cat] ?? 0) / 100);
    const maxFor: Record<StrategyCategory, number> = {
      immer_voten:    Math.min(100, Math.max(floor("immer_voten"),    Math.round(base * 3))),
      lieblingsautor: Math.min(100, Math.max(floor("lieblingsautor"), Math.round(base * 2.5))),
      bevorzugt:      Math.min(100, Math.max(floor("bevorzugt"),      Math.round(base * 1.5))),
      normal:         Math.min(100, Math.max(floor("normal"),         Math.round(base))),
      niedrig:        Math.min(100, Math.max(floor("niedrig"),        Math.round(base * 0.4))),
      ignorieren:     0,
    };
    const newRule: StrategyRule = {
      username: clean, category,
      maxWeightPct: maxFor[category],
      minWeightPct: category === "immer_voten" ? 10 : 0,
      enabled: category !== "ignorieren",
      source: "Manuell",
      sharePct: 0, voteCount: 0, avgWeightPct: 0,
      lastVoteDaysAgo: 0, selectionReasons: [],
      manuallyModified: true,
    };
    setStrategyRules(prev => {
      if (!prev) return [newRule];
      if (prev.find(r => r.username === clean)) return prev;
      return [...prev, newRule];
    });
  }

  async function generateVotes(targetOverride?: number) {
    if (!session || !strategyRules || !accountSnapshot) return;
    const effectiveTarget = targetOverride ?? targetVotingPowerPct;
    if (targetOverride !== undefined) setTargetVotingPowerPct(targetOverride);
    setPlanLoading(true);
    setPlanError(null);
    try {
      const plan = await generateVotePlan({
        voterUsername:       session.user.username,
        currentVpBps:        accountSnapshot.votingPowerBps,
        currentVoteUsd:      accountSnapshot.currentVoteUsd,
        targetVpPct:         effectiveTarget,
        targetTomorrowVpPct: effectiveTarget,
        constraints:         DEFAULT_CONSTRAINTS,
        rules: strategyRules.map(r => ({
          username:         r.username,
          category:         r.category,
          maxWeightPct:     r.maxWeightPct ?? 100,
          minWeightPct:     r.minWeightPct ?? 0,
          enabled:          r.enabled,
          selectionReasons: r.selectionReasons,
        }))
      }, session.token);
      setVotePlan(plan);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : "Plan konnte nicht generiert werden");
    } finally {
      setPlanLoading(false);
    }
  }

  function buildActiveAuthors(): string[] {
    if (!strategyRules) return [];
    const allActive = strategyRules
      .filter(r => r.enabled && r.category !== "ignorieren")
      .map(r => r.username.toLowerCase().trim())
      .filter(Boolean);
    return [...new Set(allActive)];
  }

  async function loadOpportunities() {
    if (!session || !strategyRules) return;
    if (autoScanRunningRef.current) return;   // a scan (full load or poll) is already in flight
    const unique = buildActiveAuthors();

    console.log(
      `[VoteBroker] loadOpportunities — Strategy has ${strategyRules.length} rules, ` +
      `${unique.length} unique active authors`,
      unique
    );

    if (unique.length === 0) return;
    autoScanRunningRef.current = true;
    setOpportunitiesLoading(true);
    setOpportunitiesError(null);
    try {
      const result = await getVoteOpportunities(unique, session.user.username, session.token);
      const voted = recentlyVotedKeysRef.current;
      const filtered = voted.size === 0
        ? result.opportunities
        : result.opportunities.map(p =>
            voted.has(`${p.author}/${p.permlink}`)
              ? { ...p, alreadyVoted: true, eligible: false }
              : p
          );
      setOpportunities(filtered);
      setOpportunitiesMeta(result.meta);
      setPendingOpportunities([]);  // manual scan clears pending banner
      setLastScannedAt(new Date());
      refreshSnapshot();

      console.log("[VoteBroker] Opportunity scan complete:", {
        requested:    result.meta.requestedAuthors,
        scanned:      result.meta.scannedAuthors,
        totalPosts:   result.meta.totalPosts,
        eligible:     result.meta.eligiblePosts,
        perAuthor:    result.meta.perAuthor,
      });

      const noPostAuthors = Object.entries(result.meta.perAuthor)
        .filter(([, v]) => v.noRecentPosts)
        .map(([k]) => k);
      if (noPostAuthors.length > 0) {
        console.warn("[VoteBroker] Authors with no recent posts on Steem:", noPostAuthors);
      }
    } catch (err) {
      setOpportunitiesError(err instanceof Error ? err.message : "Fehler beim Laden der offenen Votes");
    } finally {
      setOpportunitiesLoading(false);
      autoScanRunningRef.current = false;
    }
  }
  loadOpportunitiesRef.current = loadOpportunities; // keep ref pointed at latest closure

  // ── Background auto-poll (silent, no spinner, deduplicates against current list) ──
  async function backgroundPollOpportunities() {
    if (!session || !strategyRules) return;
    if (opportunitiesLoading || autoScanRunningRef.current) return;
    if (document.hidden) return;

    const unique = buildActiveAuthors();
    if (unique.length === 0) return;

    autoScanRunningRef.current = true;
    try {
      const result = await getVoteOpportunities(unique, session.user.username, session.token);
      const voted = recentlyVotedKeysRef.current;

      const knownKeys = new Set(
        (opportunitiesRef.current ?? []).map(p => `${p.author}/${p.permlink}`)
      );

      // Posts not yet tracked at all that are now eligible
      const fresh = result.opportunities
        .filter(p => !knownKeys.has(`${p.author}/${p.permlink}`))
        .filter(p => !voted.has(`${p.author}/${p.permlink}`))
        .filter(p => p.eligible);

      setLastScannedAt(new Date());

      // Always update opportunities silently so Dashboard (and all tabs) see current data.
      // This covers two cases: new eligible posts and previously-ineligible posts that are now eligible.
      setOpportunities(prev => {
        const incomingMap = new Map(result.opportunities.map(p => [`${p.author}/${p.permlink}`, p]));
        const existing = prev ?? [];

        // Update eligibility of tracked posts from fresh scan data
        const updated = existing.map(p => {
          const key = `${p.author}/${p.permlink}`;
          if (voted.has(key)) return { ...p, alreadyVoted: true, eligible: false };
          return incomingMap.get(key) ?? p;
        });

        if (fresh.length === 0) return updated;

        // Prepend new eligible posts that weren't tracked yet
        const updatedKeys = new Set(existing.map(p => `${p.author}/${p.permlink}`));
        const toAdd = fresh.filter(p => !updatedKeys.has(`${p.author}/${p.permlink}`));
        return toAdd.length > 0 ? [...toAdd, ...updated] : updated;
      });

      if (fresh.length > 0) {
        // Accumulate in pending for the banner on DNA tab
        setPendingOpportunities(prev => {
          const prevKeys = new Set(prev.map(p => `${p.author}/${p.permlink}`));
          const toAdd = fresh.filter(p => !prevKeys.has(`${p.author}/${p.permlink}`));
          return toAdd.length > 0 ? [...prev, ...toAdd] : prev;
        });
        console.log(`[VoteBroker] Background poll: ${fresh.length} new eligible post(s) found`);
      }
    } catch {
      // Silent — retry next interval
    } finally {
      autoScanRunningRef.current = false;
    }
  }
  // Sync ref so setInterval always calls the latest closure (fixes stale closure bug)
  backgroundPollRef.current = backgroundPollOpportunities;

  function showPendingOpportunities() {
    setOpportunities(prev => {
      if (!prev) return pendingOpportunities;
      const knownKeys = new Set(prev.map(p => `${p.author}/${p.permlink}`));
      const toAdd = pendingOpportunities.filter(p => !knownKeys.has(`${p.author}/${p.permlink}`));
      return toAdd.length > 0 ? [...toAdd, ...prev] : prev; // new posts at top
    });
    setPendingOpportunities([]);
  }

  // ── Single vote: Keychain if available, server as fallback ─────────────────
  async function doVote(target: { author: string; permlink: string; weightBps: number; strategyCategory?: string; source?: VoteSource }): Promise<{ transactionId: string }> {
    if (!session) throw new VoteBroadcastError("session_expired", "Session abgelaufen.");

    if (keychainAvailable && window.steem_keychain) {
      const voteOp = ["vote", {
        voter:    session.user.username,
        author:   target.author,
        permlink: target.permlink,
        weight:   target.weightBps
      }];
      return new Promise((resolve, reject) => {
        window.steem_keychain!.requestBroadcast(
          session!.user.username,
          [voteOp],
          "Posting",
          (response) => {
            if (!response.success) {
              reject(new VoteBroadcastError("keychain_rejected",
                response.error ?? response.message ?? "Keychain hat den Vote abgelehnt."));
              return;
            }
            const txId = response.result?.id ?? "keychain_tx";
            // Audit log via backend — fire and forget
            executeVote(session!.token, {
              author: target.author, permlink: target.permlink,
              weightBps: target.weightBps, broadcastMode: "keychain", transactionId: txId,
              strategyCategory: target.strategyCategory,
              source: target.source,
            }).catch(() => {});
            resolve({ transactionId: txId });
          }
        );
      });
    }

    // Fallback: server-side vote
    const res = await executeVote(session.token, {
      author: target.author, permlink: target.permlink, weightBps: target.weightBps,
      strategyCategory: target.strategyCategory,
      source: target.source,
    });
    return { transactionId: res.transactionId };
  }

  async function executeStrategyVotes(
    targets: Array<{ author: string; permlink: string; weightBps: number; strategyCategory?: string; category?: string }>
  ): Promise<VoteBatchResult> {
    if (!session) return { ok: 0, failed: 0, skipped: 0, results: [] };
    let ok = 0, failed = 0, skipped = 0;
    const results: VoteBatchResult["results"] = [];

    for (const target of targets) {
      try {
        const res = await doVote({
          ...target,
          strategyCategory: target.strategyCategory ?? target.category,
          source: "vote_plan",
        });
        ok++;
        results.push({ author: target.author, permlink: target.permlink, status: "success", transactionId: res.transactionId });
        const key = `${target.author}/${target.permlink}`;
        recentlyVotedKeysRef.current.add(key);
        setTimeout(() => recentlyVotedKeysRef.current.delete(key), 90_000);
        setOpportunities(prev => prev?.map(p =>
          p.author === target.author && p.permlink === target.permlink
            ? { ...p, alreadyVoted: true, eligible: false } : p
        ) ?? null);
        setRecentVotes(prev => [{
          author: target.author, permlink: target.permlink, title: "",
          weightPct: Math.round(target.weightBps / 100 * 10) / 10,
          votedAt: new Date().toISOString(),
        }, ...prev].slice(0, 20));
        setVoteExecutionCount(n => n + 1);
      } catch (err) {
        const msg  = err instanceof Error ? err.message : String(err);
        const code = err instanceof VoteBroadcastError ? err.code : "broadcast_failed";
        const isAlreadyVoted = code === "already_voted" || msg.includes("already");
        if (isAlreadyVoted) {
          skipped++;
          results.push({ author: target.author, permlink: target.permlink, status: "skipped", errorMessage: "Bereits gevoted", errorCode: "already_voted" });
          // Mark as voted in UI
          setOpportunities(prev => prev?.map(p =>
            p.author === target.author && p.permlink === target.permlink
              ? { ...p, alreadyVoted: true, eligible: false } : p
          ) ?? null);
        } else {
          failed++;
          results.push({ author: target.author, permlink: target.permlink, status: "failed", errorMessage: msg, errorCode: code });
        }
      }
      if (targets.indexOf(target) < targets.length - 1) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }
    // After batch is done, refresh VP and re-scan opportunities
    if (ok + skipped > 0) {
      setTimeout(() => refreshSnapshot(), 5_000);
      setTimeout(() => refreshSnapshot(), 12_000); // second pass for slow nodes
      if (opportunities !== null) setTimeout(() => loadOpportunities(), 9_000);
    }
    return { ok, failed, skipped, results };
  }

  // Direct single-vote executor — throws on any failure, returns real transactionId.
  // source defaults to "vote_plan" (DNA-tab single votes); OpportunitiesView passes
  // "opportunities" so the dashboard can badge those runs as manual votes.
  async function executeSingleVote(target: { author: string; permlink: string; weightBps: number; strategyCategory?: string; source?: VoteSource }): Promise<{ transactionId: string }> {
    const result = await doVote({ ...target, source: target.source ?? "vote_plan" }); // Keychain if available, server fallback
    // Track in dashboard recent votes
    setRecentVotes(prev => [{
      author:    target.author,
      permlink:  target.permlink,
      title:     "",
      weightPct: Math.round(target.weightBps / 100 * 10) / 10,
      votedAt:   new Date().toISOString(),
    }, ...prev].slice(0, 20));
    setVoteExecutionCount(n => n + 1);
    // Mark as voted in opportunities + recentlyVoted guard
    const key = `${target.author}/${target.permlink}`;
    recentlyVotedKeysRef.current.add(key);
    setTimeout(() => recentlyVotedKeysRef.current.delete(key), 90_000);
    setOpportunities(prev => prev?.map(p =>
      p.author === target.author && p.permlink === target.permlink
        ? { ...p, alreadyVoted: true, eligible: false }
        : p
    ) ?? null);
    // Refresh VP after the Steem node has processed the transaction (two passes for slow nodes)
    setTimeout(() => refreshSnapshot(), 5_000);
    setTimeout(() => refreshSnapshot(), 12_000);
    if (opportunities !== null) setTimeout(() => loadOpportunities(), 9_000);
    return { transactionId: result.transactionId };
  }

  function changeLocale(nextLocale: Locale) {
    setLocale(nextLocale);
    window.localStorage.setItem("votebroker.locale", nextLocale);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    setExecution(null);
    setExecutionError(null);

    try {
      const quote = await quoteVote({
        username,
        author,
        permlink,
        desiredVoteUsd,
        timingMode,
        voteDelayMinutes: timingMode === "manual" ? voteDelayMinutes : undefined,
        plannedVotesToday,
        targetVotingPowerBps: targetVotingPowerPct * 100
      });
      setResult(quote);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setLoading(false);
    }
  }

  async function connectSteem() {
    setAuthLoading(true);
    setAuthError(null);

    try {
      const url = await getSteemConnectUrl();
      window.location.assign(url);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Login could not be started");
      setAuthLoading(false);
    }
  }

  async function connectKeychain() {
    const username = keychainUsername.replace(/^@/, "").toLowerCase().trim();
    if (!username) return;
    if (!window.steem_keychain) {
      setAuthError(t("loginKeychainNotInstalled"));
      return;
    }
    setAuthLoading(true);
    setAuthError(null);
    try {
      const { nonce } = await getKeychainChallenge();
      const { signature, publicKey } = await new Promise<{ signature: string; publicKey: string }>((resolve, reject) => {
        window.steem_keychain!.requestSignBuffer(
          username,
          nonce,
          "Posting",
          (resp) => {
            if (resp.success && resp.result)
              resolve({ signature: resp.result, publicKey: resp.publicKey ?? "" });
            else
              reject(new Error(resp.error ?? resp.message ?? "Keychain signing abgebrochen."));
          },
          null,
          "VoteBroker Login"
        );
      });
      const nextSession = await verifyKeychainLogin({ username, nonce, signature, publicKey });
      setSession(nextSession);
      setUsername(nextSession.user.username);
      window.localStorage.setItem("votebroker.session", JSON.stringify(nextSession));
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Keychain-Login fehlgeschlagen.");
    } finally {
      setAuthLoading(false);
    }
  }

  async function disconnect() {
    if (session) {
      await signOut(session.token);
    }
    setSession(null);
    setHasAuthority(null);
    setAuthorityGrantUrl("");
    setAccountSnapshot(null);
    setCurationProfile(null);
    window.localStorage.removeItem("votebroker.session");
  }

  async function updateConsent(type: ConsentType, action: "grant" | "revoke") {
    if (!session) {
      setConsentError("Please connect with SteemConnect first.");
      return;
    }

    setConsentLoading(type);
    setConsentError(null);
    try {
      const nextState = action === "grant"
        ? await grantConsent(session.token, type)
        : await revokeConsent(session.token, type);
      setConsentState(nextState);
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : "Consent could not be updated");
    } finally {
      setConsentLoading(null);
    }
  }

  async function broadcastQuotedVote() {
    if (!session || !result) {
      setExecutionError({ message: "Bitte zuerst mit SteemConnect verbinden und eine Quote erstellen.", code: "no_session" });
      return;
    }

    setExecutionError(null);
    try {
      const nextExecution = await executeVote(session.token, {
        author: result.quote.author,
        permlink: result.quote.permlink,
        weightBps: result.quote.voteWeightBps
      });
      setExecution(nextExecution);
    } catch (err) {
      const parsed = voteErrorMessage(err, locale);
      setExecutionError(parsed);
      if (parsed.code === "session_expired") {
        setSession(null);
        window.localStorage.removeItem("votebroker.session");
        setSessionExpired(true);
      }
    }
  }

  // ── PRE-LOGIN: Landing page with value proposition ───────────────────────
  if (!session) {
    const landingFeatures = [
      {
        icon: "🎯",
        title: t("featureAuthorsTitle"),
        desc: t("featureDesc"),
      },
      {
        icon: "⚡",
        title: t("featureVpTitle"),
        desc: t("featureDesc"),
      },
      {
        icon: "🔒",
        title: t("featureControlTitle"),
        desc: t("featureDesc"),
      },
    ];
    return (
      <main className="shell" style={{ minHeight: "100vh", background: "#ffffff" }}>
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "1rem 1.5rem", borderBottom: "1px solid #21262d" }}>
          <img src="/assets/branding/logo/logo-light.svg" alt="VoteBroker" height={40} style={{ display: "block", maxWidth: 160 }} />
          <label className="language-select">
            <span>{t("language")}</span>
            <select value={locale} onChange={(event) => changeLocale(event.target.value as Locale)}>
              {(() => {
                const groups: Array<{ label: string; items: typeof locales }> = [];
                let current: typeof locales = [];
                let gLabel = "🌍 Europa / América / Africa";
                for (const l of locales) {
                  if (l.separator && current.length > 0) {
                    groups.push({ label: gLabel, items: current });
                    current = [l];
                    gLabel = groups.length === 1 ? "🌏 Asia" : "🌐 Europa Wschodnia / СНГ";
                  } else {
                    current.push(l);
                  }
                }
                if (current.length > 0) groups.push({ label: gLabel, items: current });
                return groups.map(g => (
                  <optgroup key={g.label} label={g.label}>
                    {g.items.map(item => (
                      <option key={item.code} value={item.code}>{item.label}</option>
                    ))}
                  </optgroup>
                ));
              })()}
            </select>
          </label>
        </header>

        <div style={{ maxWidth: "580px", margin: "0 auto", padding: "3.5rem 1.5rem 4rem" }}>

          {/* Hero */}
          <div style={{ textAlign: "center", marginBottom: "2.5rem" }}>
            <p style={{ color: "#607078", fontSize: "0.75rem", textTransform: "uppercase", letterSpacing: "1px", fontWeight: 600, marginBottom: "0.75rem" }}>
              Community Support für Steem
            </p>
            <h1 style={{ color: "#17202a", fontSize: "1.75rem", fontWeight: 800, lineHeight: 1.25, margin: "0 0 1rem", letterSpacing: "-0.5px" }}>
              Unterstütze die Autoren,<br />die dir wichtig sind
            </h1>
            <p style={{ color: "#607078", fontSize: "0.95rem", lineHeight: 1.6, margin: 0, maxWidth: "460px", marginInline: "auto" }}>
              VoteBroker ist ein Curation-Management-System für Steem. Es hilft dir,
              deine Lieblingsautoren regelmäßig und nachhaltig zu supporten —
              ohne deine Voting Power zu erschöpfen.
            </p>
          </div>

          {/* Feature list */}
          <div style={{ display: "flex", flexDirection: "column" as const, gap: "0.75rem", marginBottom: "2.5rem" }}>
            {landingFeatures.map(f => (
              <div key={f.title} style={{
                display: "flex", gap: "0.85rem", alignItems: "flex-start",
                background: "#f0f5f7", border: "1px solid #21262d", borderRadius: "10px",
                padding: "0.85rem 1rem",
              }}>
                <span style={{ fontSize: "1.35rem", lineHeight: 1, marginTop: "0.05rem", flexShrink: 0 }}>{f.icon}</span>
                <div>
                  <p style={{ color: "#17202a", fontSize: "0.88rem", fontWeight: 600, margin: "0 0 0.2rem" }}>{f.title}</p>
                  <p style={{ color: "#607078", fontSize: "0.8rem", lineHeight: 1.5, margin: 0 }}>{f.desc}</p>
                </div>
              </div>
            ))}
          </div>

          {/* Alerts */}
          {sessionExpired && (
            <div className="notice danger" style={{ marginBottom: "1rem" }}>
              <AlertTriangle size={16} />
              <div>
                <strong>Session abgelaufen.</strong>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.82rem" }}>Der Server wurde neugestartet. Bitte erneut einloggen.</p>
              </div>
            </div>
          )}
          {authError && (
            <div className="notice danger" style={{ marginBottom: "1rem" }}>
              <AlertTriangle size={16} />
              {authError}
            </div>
          )}

          {/* Keychain login — always visible */}
          <div style={{ marginBottom: "0.75rem" }}>
            <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.5rem" }}>
              <input
                type="text"
                placeholder={t("loginUsernamePlaceholder")}
                value={keychainUsername}
                onChange={e => setKeychainUsername(e.target.value)}
                onKeyDown={e => e.key === "Enter" && connectKeychain()}
                disabled={authLoading}
                style={{ flex: 1, background: "#f8fbfc", border: "1px solid #dde8ed", borderRadius: "8px", color: "#17202a", fontSize: "0.95rem", padding: "0.75rem 1rem" }}
              />
              <button
                className="secondary-button"
                disabled={authLoading || !keychainUsername.trim()}
                type="button"
                onClick={connectKeychain}
                style={{ padding: "0.75rem 1.25rem", fontSize: "0.95rem", fontWeight: 700, borderRadius: "8px", whiteSpace: "nowrap" }}
              >
                <ShieldCheck size={18} />
                {authLoading ? t("loginKeychainSigning") : t("loginWithKeychain")}
              </button>
            </div>
            <p style={{
              fontSize: "0.73rem", margin: 0, textAlign: "center",
              color: keychainAvailable === true ? "#16a34a" : keychainAvailable === false ? "#c77a14" : "#8fa4b0"
            }}>
              {keychainAvailable === true
                ? `✓ ${t("loginKeychainHint")}`
                : keychainAvailable === false
                  ? `⚠ ${t("loginKeychainNotInstalled")}`
                  : "…"
              }
            </p>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", margin: "0.75rem 0" }}>
            <hr style={{ flex: 1, border: "none", borderTop: "1px solid #dde8ed" }} />
            <span style={{ color: "#8fa4b0", fontSize: "0.75rem" }}>{t("loginOrSeparator")}</span>
            <hr style={{ flex: 1, border: "none", borderTop: "1px solid #dde8ed" }} />
          </div>

          <button
            className="secondary-button"
            disabled={authLoading}
            style={{ width: "100%", justifyContent: "center", padding: "0.85rem 1.5rem", fontSize: "0.9rem", fontWeight: 700, borderRadius: "8px", opacity: 0.8 }}
            type="button"
            onClick={connectSteem}
          >
            <ShieldCheck size={18} />
            {authLoading ? t("connecting") : t("loginWithSteemLogin")}
          </button>

          <p style={{ color: "#8fa4b0", fontSize: "0.73rem", marginTop: "0.85rem", textAlign: "center", lineHeight: 1.6 }}>
            {t("loginSteemLoginHint")}
          </p>
        </div>
      </main>
    );
  }

  // ── POST-LOGIN: Tabbed layout ─────────────────────────────────────────────
  return (
    <main className="shell">

      {/* Compact topbar */}
      <header data-testid="app-ready" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0.75rem 1.5rem", borderBottom: "1px solid #21262d", background: "#ffffff", flexWrap: "wrap", gap: "0.5rem" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "1rem" }}>
          <img src="/assets/branding/logo/logo-light.svg" alt="VoteBroker" height={36} style={{ display: "block", maxWidth: 148 }} />
          {accountSnapshot ? (
            <span style={{ color: "#607078", fontSize: "0.82rem" }}>
              @{accountSnapshot.username} · <b style={{ color: "#17202a" }}>{accountSnapshot.steemPowerSp.toFixed(0)} SP</b> · <b style={{ color: "#17202a" }}>{(accountSnapshot.votingPowerBps / 100).toFixed(1)}%</b> VP · ~<b style={{ color: "#17202a" }}>${accountSnapshot.currentVoteUsd.toFixed(4)}</b>
            </span>
          ) : (
            <span style={{ color: "#607078", fontSize: "0.82rem" }}>@{session.user.username}</span>
          )}
          {hasAuthority === false && (
            keychainAvailable
              ? <button
                  type="button"
                  onClick={() => {
                    window.steem_keychain!.requestAddAccountAuthority(
                      session.user.username, "votebroker", "Posting", 1,
                      (resp) => { if (resp.success) refreshAuthority(); }
                    );
                  }}
                  style={{ background: "none", cursor: "pointer", color: "#f0883e", fontSize: "0.78rem", textDecoration: "none", border: "1px solid #f0883e", padding: "0.15rem 0.5rem", borderRadius: "4px" }}
                >
                  ⚡ {t("consentGrantAuthority")}
                </button>
              : <a href={authorityGrantUrl} style={{ color: "#f0883e", fontSize: "0.78rem", textDecoration: "none", border: "1px solid #f0883e", padding: "0.15rem 0.5rem", borderRadius: "4px" }}>
              ⚠ {t("consentGrantAuthority")}
            </a>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          <label className="language-select">
            <span>{t("language")}</span>
            <select value={locale} onChange={(event) => changeLocale(event.target.value as Locale)}>
              {(() => {
                const groups: Array<{ label: string; items: typeof locales }> = [];
                let current: typeof locales = [];
                let gLabel = "🌍 Europa / América / Africa";
                for (const l of locales) {
                  if (l.separator && current.length > 0) {
                    groups.push({ label: gLabel, items: current });
                    current = [l];
                    gLabel = groups.length === 1 ? "🌏 Asia" : "🌐 Europa Wschodnia / СНГ";
                  } else {
                    current.push(l);
                  }
                }
                if (current.length > 0) groups.push({ label: gLabel, items: current });
                return groups.map(g => (
                  <optgroup key={g.label} label={g.label}>
                    {g.items.map(item => (
                      <option key={item.code} value={item.code}>{item.label}</option>
                    ))}
                  </optgroup>
                ));
              })()}
            </select>
          </label>
          <button className="secondary-button" type="button" onClick={disconnect} style={{ padding: "0.3rem 0.75rem", fontSize: "0.8rem" }}>
            {t("signout")}
          </button>
        </div>
      </header>

      {/* Tab navigation */}
      <nav style={{ display: "flex", borderBottom: "1px solid #21262d", background: "#ffffff", padding: "0 1.5rem" }}>
        {(["dna", "dashboard", "copilot", "community", "opportunities", "billing"] as const).map((tab) => {
          const labels: Record<string, string> = {
            dna: t("tabDna"),
            dashboard: t("tabDashboard"),
            copilot: t("tabCopilot"),
            community: t("tabCommunity"),
            opportunities: t("tabOpportunities"),
            billing: t("tabSettings"),
          };
          return (
            <button
              key={tab}
              type="button"
              data-testid={`tab-${tab}`}
              onClick={() => setActiveTab(tab)}
              style={{
                background: "none", border: "none", cursor: "pointer",
                padding: "0.75rem 1.25rem", fontSize: "0.875rem", fontWeight: 500,
                color: activeTab === tab ? "#17202a" : "#607078",
                borderBottom: activeTab === tab ? "2px solid #58a6ff" : "2px solid transparent",
                marginBottom: "-1px"
              }}
            >
              {labels[tab]}
            </button>
          );
        })}
        {/* Admin tab — only visible for owner */}
        {isAdmin(session) && (
          <button
            type="button"
            onClick={() => setActiveTab("admin")}
            style={{
              background: "none", border: "none", cursor: "pointer",
              padding: "0.75rem 1.25rem", fontSize: "0.875rem", fontWeight: 500,
              color: activeTab === "admin" ? "#d97706" : "#607078",
              borderBottom: activeTab === "admin" ? "2px solid #f0a500" : "2px solid transparent",
              marginBottom: "-1px", marginLeft: "auto"
            }}
          >
            🛡 Admin
          </button>
        )}
      </nav>

      {/* Tab: Vote-DNA */}
      {activeTab === "dna" && (
        <CurationDnaPanel
            error={curationError}
            loading={curationLoading}
            profile={curationProfile}
            session={session}
            strategyRules={strategyRules}
            onStrategyChange={setStrategyRules}
            opportunities={opportunities}
            opportunitiesMeta={opportunitiesMeta}
            opportunitiesLoading={opportunitiesLoading}
            opportunitiesError={opportunitiesError}
            accountSnapshot={accountSnapshot}
            onLoadOpportunities={loadOpportunities}
            pendingOpportunitiesCount={pendingOpportunities.length}
            lastScannedAt={lastScannedAt}
            onShowPendingOpportunities={showPendingOpportunities}
            onExecuteVotes={executeStrategyVotes}
            onExecuteSingle={executeSingleVote}
            onPlanExecuted={() => setVotePlan(null)}
            votePlan={votePlan}
            planLoading={planLoading}
            planError={planError}
            onGenerateVotes={generateVotes}
            onGenerateWithTarget={generateVotes}
            targetVotingPowerPct={targetVotingPowerPct}
            locale={locale}
            onNavigate={setActiveTab}
          />
      )}

      {/* Tab: Dashboard */}
      {activeTab === "dashboard" && (
        <UserDashboard
          session={session}
          locale={locale}
          timezone={timezone}
          snapshot={accountSnapshot}
          snapshotLoading={snapshotLoading}
          snapshotRefreshedAt={snapshotRefreshedAt ?? undefined}
          strategyRules={strategyRules}
          opportunities={opportunities}
          opportunitiesLoading={opportunitiesLoading}
          opportunitiesMeta={opportunitiesMeta}
          lastScannedAt={lastScannedAt ?? undefined}
          votePlan={votePlan}
          curationProfile={curationProfile}
          recentVotes={recentVotes}
          voteExecutionCount={voteExecutionCount}
          onTabChange={setActiveTab}
          onGenerateVotes={generateVotes}
          onLoadOpportunities={loadOpportunities}
          onRefreshSnapshot={refreshSnapshot}
        />
      )}

      {/* Tab: CoPilot */}
      {activeTab === "copilot" && (
        <CopilotView
          session={session}
          locale={locale}
          timezone={timezone}
          onTabChange={setActiveTab}
        />
      )}

      {/* Tab: Community */}
      {activeTab === "community" && (
        <div style={{ padding: "1.25rem 1.5rem" }}>
          {/* Author Intelligence — full width, top section */}
          <AuthorIntelligenceSection
            data={authorIntelligence}
            loading={authorIntelligenceLoading}
            locale={locale}
          />
          {/* Signal-Kuratoren Radar */}
          <div style={{ marginTop: "2.5rem" }}>
            <WhaleSignalSection
              data={whaleSignals}
              loading={whaleSignalsLoading}
              onAddToStrategy={addAuthorToStrategy}
              t={t}
            />
          </div>
        </div>
      )}

      {/* Tab: Opportunities */}
      {activeTab === "opportunities" && (
        <OpportunitiesView
          data={topOpportunities}
          loading={topOpportunitiesLoading}
          locale={locale}
          session={session}
          onAddToStrategy={(author, category) => addAuthorToStrategy(author, category as import("./strategyTypes").StrategyCategory)}
          onExecuteVote={executeSingleVote}
        />
      )}

      {/* Tab: Billing / Einstellungen */}
      {activeTab === "billing" && (
        <div>
          <TimezoneSettings
            locale={locale} timezone={timezone}
            onLocaleChange={changeLocale} onTimezoneChange={setTimezone}
            t={t}
          />
          <AuthorityPanel
            grantUrl={authorityGrantUrl}
            hasAuthority={hasAuthority}
            session={session}
            locale={locale}
            keychainAvailable={keychainAvailable}
            onKeychainGrant={refreshAuthority}
          />
          <ConsentPanel
            catalog={consentCatalog}
            consentError={consentError}
            loadingType={consentLoading}
            onGrant={(type) => updateConsent(type, "grant")}
            onRevoke={(type) => updateConsent(type, "revoke")}
            session={session}
            state={consentState}
            t={t}
            locale={locale}
          />
        </div>
      )}

      {/* Tab: Admin Dashboard — only for @jan-philippvieth */}
      {activeTab === "admin" && isAdmin(session) && (
        <AdminDashboard session={session} />
      )}

    </main>
  );
}


