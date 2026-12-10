import { test } from "node:test";
import assert from "node:assert/strict";
import { ENDPOINT_PRESETS } from "./summarizer";

test("endpoint presets have unique labels, unique endpoints, and http(s) URLs", () => {
  const labels = new Set<string>();
  const endpoints = new Set<string>();
  for (const preset of ENDPOINT_PRESETS) {
    assert.ok(preset.label.trim().length > 0);
    assert.ok(!labels.has(preset.label), `duplicate preset label: ${preset.label}`);
    assert.ok(!endpoints.has(preset.endpoint), `duplicate preset endpoint: ${preset.endpoint}`);
    assert.match(preset.endpoint, /^https?:\/\//);
    labels.add(preset.label);
    endpoints.add(preset.endpoint);
  }
});

test("Nodecode preset targets api.nodecode.ai with nodecode-cyber-v1 and no referral URL", () => {
  const nodecode = ENDPOINT_PRESETS.find((p) => p.label === "Nodecode");
  assert.ok(nodecode, "Nodecode preset missing");
  assert.equal(nodecode.endpoint, "https://api.nodecode.ai/v1");
  assert.equal(nodecode.model, "nodecode-cyber-v1");
  assert.equal(nodecode.refUrl, undefined);
});

test("Local preset leaves model null so the local server chooses", () => {
  const local = ENDPOINT_PRESETS.find((p) => p.endpoint === "http://localhost:8080/v1");
  assert.ok(local, "Local preset missing");
  assert.equal(local.model, null);
});
