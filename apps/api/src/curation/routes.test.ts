import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../app.js";

function generateBody(selectionReasons: string[]) {
  return {
    voterUsername: "alice",
    currentVpBps: 9_000,
    currentVoteUsd: 0.5,
    rules: [{ username: "bob", category: "normal", enabled: true, selectionReasons }]
  };
}

async function postGenerate(selectionReasons: string[]) {
  const app = await buildApp({ logger: false });
  try {
    return await app.inject({ method: "POST", url: "/api/curation/generate", payload: generateBody(selectionReasons) });
  } finally {
    await app.close();
  }
}

// Without a session the handler answers 401, so a 401 proves the body passed validation.
test("generate accepts selectionReasons at the limits", async () => {
  const res = await postGenerate(Array.from({ length: 20 }, () => "x".repeat(100)));
  assert.equal(res.statusCode, 401);
});

test("generate rejects more than 20 selectionReasons", async () => {
  const res = await postGenerate(Array.from({ length: 21 }, () => "reason"));
  assert.equal(res.statusCode, 400);
});

test("generate rejects a selectionReason longer than 100 characters", async () => {
  const res = await postGenerate(["x".repeat(101)]);
  assert.equal(res.statusCode, 400);
});
