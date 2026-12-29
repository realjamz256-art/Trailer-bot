import assert from "node:assert/strict";
import test from "node:test";
import {
  isApplicationReady,
  setApplicationReady,
  setRedisReady,
  setRedisRequired,
} from "./readiness.ts";

test("requires Redis readiness only when bot mode uses Redis", () => {
  setApplicationReady(true);
  setRedisRequired(true);
  setRedisReady(false);
  assert.equal(isApplicationReady(), false);

  setRedisReady(true);
  assert.equal(isApplicationReady(), true);

  setRedisRequired(false);
  setRedisReady(false);
  assert.equal(isApplicationReady(), true);
  setApplicationReady(false);
});
