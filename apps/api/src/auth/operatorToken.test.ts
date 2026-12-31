import assert from "node:assert/strict";
import test from "node:test";
import { operatorTokenMatches } from "./operatorToken.js";

const expected = "op-token-for-tests";

test("operator token matches only the configured value", () => {
  assert.equal(operatorTokenMatches(expected, expected), true);
  assert.equal(operatorTokenMatches("op-token-for-tesTS", expected), false);
  assert.equal(operatorTokenMatches("short", expected), false);
  assert.equal(operatorTokenMatches(`${expected}-longer`, expected), false);
});

test("missing header or unset operator token never matches", () => {
  assert.equal(operatorTokenMatches(undefined, expected), false);
  assert.equal(operatorTokenMatches("", expected), false);
  assert.equal(operatorTokenMatches("", ""), false);
  assert.equal(operatorTokenMatches("anything", ""), false);
});

test("repeated header uses its first value", () => {
  assert.equal(operatorTokenMatches([expected, "other"], expected), true);
  assert.equal(operatorTokenMatches(["other", expected], expected), false);
  assert.equal(operatorTokenMatches([], expected), false);
});
