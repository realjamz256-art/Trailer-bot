import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPRESSION_CRF_LEVELS,
  parseCrfLevels,
} from "./video-quality-config.ts";

test("uses the supplied defaults when CRF configuration is empty", () => {
  assert.deepEqual(parseCrfLevels(undefined), DEFAULT_COMPRESSION_CRF_LEVELS);
  assert.deepEqual(parseCrfLevels("  ", [24, 28]), [24, 28]);
});

test("parses an increasing CRF ladder", () => {
  assert.deepEqual(parseCrfLevels("24, 28, 33"), [24, 28, 33]);
});

test("rejects malformed, unordered, or out-of-range CRF ladders", () => {
  for (const value of ["24", "24,24", "28,24", "17,30", "24,41", "x,32"]) {
    assert.throws(() => parseCrfLevels(value), /CRF levels/u);
  }
});
