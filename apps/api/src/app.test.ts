import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "./app.js";

test("admin routes refuse a request without session", async () => {
  const app = await buildApp({ logger: false });
  try {
    const res = await app.inject({ method: "GET", url: "/api/admin/overview" });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "admin_access_required" });
  } finally {
    await app.close();
  }
});

test("API docs are served", async () => {
  const app = await buildApp({ logger: false });
  try {
    const page = await app.inject({ method: "GET", url: "/api/docs" });
    assert.equal(page.statusCode, 200);
    assert.match(String(page.headers["content-type"]), /^text\/html/);

    const spec = await app.inject({ method: "GET", url: "/api/docs/json" });
    assert.equal(spec.statusCode, 200);
    assert.equal(spec.json().info.title, "VoteBroker API");
  } finally {
    await app.close();
  }
});

test("CORS preflight allows the API's write methods", async () => {
  const app = await buildApp({ logger: false });
  try {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/strategy",
      headers: { origin: "https://example.test", "access-control-request-method": "DELETE" }
    });
    assert.equal(res.statusCode, 204);
    assert.match(String(res.headers["access-control-allow-methods"]), /\bDELETE\b/);
  } finally {
    await app.close();
  }
});
