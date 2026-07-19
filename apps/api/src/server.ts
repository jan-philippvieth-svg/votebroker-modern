import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify from "fastify";
import { registerAuthRoutes } from "./auth/routes.js";
import { registerConsentRoutes } from "./consent/routes.js";
import { registerCurationRoutes, registerUserSettingsRoutes, registerCopilotActivityRoute } from "./curation/routes.js";
import { getDb } from "./db/index.js";
import { syncPostOutcomesFromGvo } from "./chain/postOutcomes.js";
import { backfillModelPredictions } from "./chain/modelPredictions.js";
import { registerOperatorRoutes } from "./operator/routes.js";
import { registerRoutes, registerTodayVotesRoute } from "./routes.js";
import { registerAdminRoutes } from "./admin/routes.js";
import { startDailyFeePostScheduler, runDailyFeePost } from "./jobs/dailyFeePost.js";
import { startDailyDevlogScheduler, generateDevlogDraft } from "./jobs/dailyDevlog.js";
import { startVpSampler } from "./jobs/vpSampler.js";
import { startPriceSampler } from "./jobs/priceSampler.js";
import { startDbMetricsSampler } from "./jobs/dbMetricsSampler.js";
import { startWhaleEnrichment } from "./jobs/whaleEnrichment.js";
import { startPayoutSync } from "./jobs/payoutSync.js";
import { startSignalCompute } from "./jobs/signalCompute.js";
import { startCopilotShadow } from "./jobs/copilotShadowJob.js";
import { startInflowSnipe } from "./jobs/inflowSnipeJob.js";
import { startShadowOutcomeResolver } from "./jobs/shadowOutcomeResolverJob.js";
import { runV5Training } from "./jobs/v5Training.js";
import { startModelComparisonReport } from "./jobs/modelComparisonReport.js";
import { startOpportunityRefresh } from "./jobs/opportunityRefreshJob.js";
import { startGrowthSnapshotSampler } from "./jobs/growthSnapshotSampler.js";
import { startRetention } from "./jobs/retentionJob.js";
import { startWhaleHistoryScanner } from "./chain/whaleHistoryScanner.js";
import { startPostScanner } from "./jobs/postScannerJob.js";
import { registerContentRoutes } from "./admin/contentRoutes.js";
import { registerStrategyRoutes } from "./strategy/routes.js";

// Initialize DB on startup (creates tables, prunes expired sessions)
getDb();

const app = Fastify({
  logger: true,
  // Fronted by Caddy — trust X-Forwarded-* so request.ip is the real client IP.
  // Required for per-IP rate limiting to work (otherwise every request looks
  // like it comes from the reverse proxy).
  trustProxy: true
});

await app.register(cors, {
  origin: true
});

await app.register(swagger, {
  openapi: {
    info: {
      title: "VoteBroker API",
      description: "VoteBroker Curation Management API",
      version: "0.1.0",
    },
    components: {
      securitySchemes: {
        sessionToken: {
          type: "apiKey",
          in: "header",
          name: "session",
        },
      },
    },
  },
});

await app.register(swaggerUi, {
  routePrefix: "/api/docs",
  uiConfig: { docExpansion: "list" },
});
await registerAuthRoutes(app);
await registerConsentRoutes(app);
await registerCurationRoutes(app);
registerUserSettingsRoutes(app);
registerCopilotActivityRoute(app);
await registerOperatorRoutes(app);
await registerAdminRoutes(app);
await registerContentRoutes(app);
await registerStrategyRoutes(app);
await registerRoutes(app);
registerTodayVotesRoute(app);

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

await app.listen({ port, host });

const log = app.log as unknown as typeof console;

// Phase 1: backfill the canonical post-outcome table from existing data (no chain calls).
// Idempotent merge — safe on every boot; existing readers/tables are untouched.
try {
  syncPostOutcomesFromGvo(getDb(), log);
} catch (err) {
  log.warn({ err }, "[PostOutcomes] startup backfill failed (non-fatal)");
}

// Phase 2: backfill/reconcile the long-format model-prediction table from the
// legacy wide columns (vb_copilot_shadow_runs.v4_*, gvo.estimated_sp_*).
// Idempotent pure-SQL merge — safe on every boot; live dual-writes keep it fresh
// between boots (copilotShadowJob for decisions, payoutSync for estimates).
try {
  backfillModelPredictions(getDb(), log);
} catch (err) {
  log.warn({ err }, "[ModelPredictions] startup backfill failed (non-fatal)");
}

// v5 shadow model: fit its calibration from the counterfactual labels (pure SQL
// + math, no chain calls). v5 ships no priors — without this fit it won't score.
// The daily shadow resolver refits after each run to pick up new labels.
try {
  runV5Training(log);
} catch (err) {
  log.warn({ err }, "[V5Training] startup fit failed (non-fatal)");
}

// Schedulers that only register a setTimeout (no immediate I/O) — safe to start now.
// startPayoutSync's immediate run is delayed 120s internally.
startDailyFeePostScheduler(log);
startDailyDevlogScheduler(log);
startPayoutSync(log);
startModelComparisonReport(log);   // weekly v3/v4/v5 report; startup catch-up after 90s (pure SQL)

// Jobs that make immediate Steem/external API calls are delayed 30s so Docker's
// health check (start_period 90s, first check at 15s) can succeed before we
// saturate the event loop with external API calls.
setTimeout(() => {
  startPostScanner(log);   // must start before other scanners — warms vb_posts for DB-first reads
  startVpSampler(log);
  startPriceSampler(log);
  startDbMetricsSampler(log);
  startWhaleEnrichment(log);
  startCopilotShadow(log);
  startInflowSnipe(log);   // shadow-first — broadcasts only with INFLOW_SNIPE_MODE=live
  startShadowOutcomeResolver(log);
  startGrowthSnapshotSampler(log);
  startSignalCompute(log);
  startOpportunityRefresh(log);
  startRetention(log);
  startWhaleHistoryScanner(log); // periodic — keeps vb_whale_vote_details fresh so opportunities don't dry up
}, 30_000);
