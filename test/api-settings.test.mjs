import test from "node:test";
import assert from "node:assert/strict";

import {
  apiOrigin,
  apiSettingsForLocalStorage,
  imageProviderMode,
  isApiMartEndpoint,
  isVolcengineSeedreamEndpoint,
  normalizeStoredConnectionStatus,
  sanitizeProviderOverrides,
} from "../public/api-settings.js";

test("extracts an API provider origin", () => {
  assert.equal(apiOrigin("https://api.example.com/v1"), "https://api.example.com");
  assert.equal(apiOrigin("not a url"), "");
});

test("recognizes the official Volcengine Ark image provider", () => {
  assert.equal(
    isVolcengineSeedreamEndpoint("https://ark.cn-beijing.volces.com/api/v3"),
    true,
  );
  assert.equal(
    imageProviderMode("https://ark.cn-beijing.volces.com/api/v3/images/generations"),
    "volcengine-seedream",
  );
  assert.equal(imageProviderMode("https://api.example.com/v1"), "custom");
});

test("recognizes APIMart API hosts without treating the dashboard as an API", () => {
  assert.equal(isApiMartEndpoint("https://api.aiuxu.com/v1"), true);
  assert.equal(isApiMartEndpoint("https://api.apimart.ai/v1/images/generations"), true);
  assert.equal(isApiMartEndpoint("https://aiuxu.com/zh/overview"), false);
  assert.equal(imageProviderMode("https://api.apib.ai/v1"), "apimart");
});

test("keeps the explicit local Codex provider without an API endpoint", () => {
  assert.equal(imageProviderMode("", "codex-local"), "codex-local");
  assert.equal(
    imageProviderMode("https://api.aiuxu.com/v1", "codex-local"),
    "codex-local",
  );
  assert.equal(imageProviderMode("", "custom"), "custom");
});

test("clears provider-specific overrides when switching providers", () => {
  const result = sanitizeProviderOverrides(
    {
      endpoint: "https://new.example.com/v1",
      testEndpoint: "https://old.example.com/v1/models",
      editEndpoint: "https://old.example.com/v1/images/edits",
      extraBody: '{"provider":"old"}',
      extraHeaders: '{"X-Old-Key":"secret"}',
      model: "gpt-image-2",
    },
    { previousEndpoint: "https://old.example.com/v1" },
  );

  assert.equal(result.providerChanged, true);
  assert.equal(result.settings.testEndpoint, "");
  assert.equal(result.settings.editEndpoint, "");
  assert.equal(result.settings.extraBody, "");
  assert.equal(result.settings.extraHeaders, "");
  assert.equal(result.settings.model, "gpt-image-2");
});

test("preserves intentional overrides owned by the current provider", () => {
  const result = sanitizeProviderOverrides(
    {
      endpoint: "https://api.example.com/v1",
      testEndpoint: "https://health.example.net/models",
      editEndpoint: "https://images.example.net/edits",
    },
    { ownerOrigin: "https://api.example.com" },
  );

  assert.equal(result.providerChanged, false);
  assert.equal(result.settings.testEndpoint, "https://health.example.net/models");
  assert.equal(result.settings.editEndpoint, "https://images.example.net/edits");
});

test("removes a stale cross-provider legacy test endpoint", () => {
  const result = sanitizeProviderOverrides({
    endpoint: "https://new.example.com/v1",
    testEndpoint: "https://old.example.com/v1/models",
  });

  assert.deepEqual(result.cleared, ["testEndpoint"]);
  assert.equal(result.settings.testEndpoint, "");
});

test("keeps the API key and compatibility fields for long-term local use", () => {
  const stored = apiSettingsForLocalStorage({
    provider: "apimart",
    endpoint: " https://api.aiuxu.com/v1 ",
    apiKey: "test-key",
    model: "gpt-image-2.6-ext",
    apiMartVersion: "flare",
    extraHeaders: '{"X-Provider-Key":"local-secret"}',
  });

  assert.equal(stored.endpoint, "https://api.aiuxu.com/v1");
  assert.equal(stored.provider, "apimart");
  assert.equal(stored.model, "gpt-image-2.6-ext");
  assert.equal(stored.apiMartVersion, "flare");
  assert.equal(stored.apiKey, "test-key");
  assert.equal(stored.extraHeaders, '{"X-Provider-Key":"local-secret"}');
  assert.equal(stored.providerOrigin, "https://api.aiuxu.com");
  assert.equal(stored.connectionStatus, "pending");
});

test("persists only recognized API connection states", () => {
  assert.equal(normalizeStoredConnectionStatus("verified"), "verified");
  assert.equal(normalizeStoredConnectionStatus("reachable"), "reachable");
  assert.equal(normalizeStoredConnectionStatus("configured"), "configured");
  assert.equal(normalizeStoredConnectionStatus("error"), "pending");
  assert.equal(
    apiSettingsForLocalStorage(
      { endpoint: "https://api.aiuxu.com/v1" },
      { connectionStatus: "reachable" },
    ).connectionStatus,
    "reachable",
  );
});
