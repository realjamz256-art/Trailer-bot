import assert from "node:assert/strict";
import test from "node:test";
import { isApplicationReady, setApplicationReady } from "./readiness.ts";

test("reports the application readiness state", () => {
  setApplicationReady(true);
  assert.equal(isApplicationReady(), true);

  setApplicationReady(false);
  assert.equal(isApplicationReady(), false);
});
