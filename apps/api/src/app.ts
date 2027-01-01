import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuthRoutes } from "./auth/routes.js";
import { registerConsentRoutes } from "./consent/routes.js";
import { registerCurationRoutes, registerUserSettingsRoutes, registerCopilotActivityRoute } from "./curation/routes.js";
import { registerOperatorRoutes } from "./operator/routes.js";
import { registerRoutes, registerTodayVotesRoute } from "./routes.js";
import { registerAdminRoutes } from "./admin/routes.js";
import { registerContentRoutes } from "./admin/contentRoutes.js";
import { registerStrategyRoutes } from "./strategy/routes.js";

export async function buildApp(options: { logger: boolean }): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger,
    // Fronted by Caddy — trust X-Forwarded-* so request.ip is the real client IP.
    // Required for per-IP rate limiting to work (otherwise every request looks
    // like it comes from the reverse proxy).
    trustProxy: true
  });

  await app.register(cors, {
    origin: true,
    // @fastify/cors 10+ defaults to GET,HEAD,POST; the API also serves PUT/PATCH/DELETE routes.
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]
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

  return app;
}
