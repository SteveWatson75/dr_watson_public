import { afterEach, describe, expect, it, vi } from "vitest";
import { estimatedCost, MODEL_PRICING } from "../budget.js";
import { providerDefaults } from "../config.js";
import {
  approvedOpenCodeModelIds,
  modelCatalogue,
  modelCatalogueSchema,
  MODEL_CATALOGUE_VERSION,
} from "./model-catalogue.js";
import { normalizeGoModels } from "./opencode-models.js";
import { modelRoutes } from "../routing/provider-chain.js";
import modelsJson from "../../config/models.json" with { type: "json" };
import legacyJson from "../../config/legacy-models.json" with { type: "json" };

afterEach(() => vi.unstubAllEnvs());

describe("approved model catalogue", () => {
  it("validates the active configuration in config/models.json", () => {
    expect(modelCatalogueSchema.safeParse(modelsJson).success).toBe(true);
    expect(modelCatalogue.version).toBe(MODEL_CATALOGUE_VERSION);
    expect(modelCatalogue).toEqual(modelsJson);
  });

  it.each([
    ["a different version", { ...modelsJson, version: MODEL_CATALOGUE_VERSION + 1 }],
    [
      "a missing provider",
      { ...modelsJson, providers: modelsJson.providers.filter(({ id }) => id !== "anthropic") },
    ],
    [
      "an unknown tier provider",
      {
        ...modelsJson,
        tierRoutes: { ...modelsJson.tierRoutes, cheap: [{ provider: "unknown", model: "x" }] },
      },
    ],
    [
      "a tier route without a model",
      {
        ...modelsJson,
        tierRoutes: { ...modelsJson.tierRoutes, cheap: [{ provider: "opencode" }] },
      },
    ],
    [
      "a non-Ollama local fallback",
      { ...modelsJson, localFallback: { provider: "openrouter", model: "openrouter/free" } },
    ],
    [
      "a negative price",
      {
        ...modelsJson,
        pricing: modelsJson.pricing.map((price, index) =>
          index === 0 ? { ...price, input: -1 } : price,
        ),
      },
    ],
    [
      "a duplicate route",
      {
        ...modelsJson,
        tierRoutes: {
          ...modelsJson.tierRoutes,
          cheap: [
            { provider: "opencode", model: "mimo-v2.6-flash" },
            { provider: "opencode", model: "mimo-v2.6-flash" },
          ],
        },
      },
    ],
    [
      "an unknown routed model",
      {
        ...modelsJson,
        tierRoutes: {
          ...modelsJson.tierRoutes,
          cheap: [{ provider: "opencode", model: "mimo-v9.9-flash" }],
        },
      },
    ],
    [
      "a routed model with no pricing policy",
      {
        ...modelsJson,
        tierRoutes: {
          ...modelsJson.tierRoutes,
          cheap: [{ provider: "anthropic", model: "claude-opus-4" }],
        },
      },
    ],
  ])("rejects %s", (_label, source) => {
    expect(modelCatalogueSchema.safeParse(source).success).toBe(false);
  });

  it("keeps model discovery from modifying approved routes", () => {
    const before = [...approvedOpenCodeModelIds()].sort();
    normalizeGoModels({
      object: "list",
      data: [{ id: "kimi-k3", object: "model", created: 0, owned_by: "opencode" }],
    });
    expect([...approvedOpenCodeModelIds()].sort()).toEqual(before);
    expect(approvedOpenCodeModelIds().has("kimi-k3")).toBe(false);
    expect(approvedOpenCodeModelIds().has("step-5-preview")).toBe(false);
  });

  it("excludes unavailable Crouton and training-required Iceman from historical routes", () => {
    const legacyOpenCode = new Set(
      Object.values(legacyJson.tierRoutes).flatMap((routes) =>
        routes.flatMap((route) =>
          route.provider === "opencode" && route.model ? [route.model] : [],
        ),
      ),
    );
    expect([...approvedOpenCodeModelIds()].sort()).toEqual(
      [...legacyOpenCode, "qwen4-max", "kimi-k3.1-pro"]
        .filter((id) => !["crouton-alpha-free", "iceman-contributor-free"].includes(id))
        .sort(),
    );
  });
});

describe("catalogue route equivalence", () => {
  const stripMandatoryExclusions = (routes: Array<{ provider: string; model?: string }>) =>
    routes.filter(
      (route) =>
        route.provider !== "opencode" ||
        !["crouton-alpha-free", "iceman-contributor-free"].includes(route.model ?? ""),
    );

  it("keeps the cheap order equal to the frozen legacy fixture minus mandatory exclusions, with openrouter/free replaced by explicit models", () => {
    const legacyCheap = stripMandatoryExclusions(legacyJson.tierRoutes.cheap);
    const expectedCheap = legacyCheap.flatMap((route): { provider: string; model: string }[] =>
      route.provider === "openrouter" && route.model === "openrouter/free"
        ? [
            { provider: "openrouter", model: "recursive/flint-v1.1:free" },
            { provider: "openrouter", model: "google/gemma-4-26b-a4b-it:free" },
          ]
        : [{ provider: route.provider, model: route.model! }],
    );
    expect(modelRoutes("cheap", "auto")).toEqual(expectedCheap);
  });

  it("changes standard only by promoting MiMo V2.6 Pro ahead of DeepSeek Flash, with openrouter/free replaced by explicit models", () => {
    const legacy = stripMandatoryExclusions(legacyJson.tierRoutes.standard) as {
      provider: string;
      model: string;
    }[];
    const expectedStandard: { provider: string; model: string }[] = [];
    for (let i = 0; i < legacy.length; i++) {
      const route = legacy[i]!;
      if (i === 0) {
        expectedStandard.push(legacy[1]!);
      } else if (i === 1) {
        expectedStandard.push(legacy[0]!);
      } else {
        expectedStandard.push(route);
      }
    }
    const withExplicitModels = expectedStandard.flatMap(
      (route): { provider: string; model: string }[] =>
        route.provider === "openrouter" && route.model === "openrouter/free"
          ? [
              { provider: "openrouter", model: "recursive/flint-v1.1:free" },
              { provider: "openrouter", model: "google/gemma-4-26b-a4b-it:free" },
              { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
            ]
          : [route],
    );
    expect(modelRoutes("standard", "auto")).toEqual(withExplicitModels);
  });

  it("changes hard only by adding the evaluated Round 2 leaders ahead of the legacy recovery paths, with openrouter/free replaced by explicit models", () => {
    const legacyHard = stripMandatoryExclusions(legacyJson.tierRoutes.hard);
    const expectedHard = [
      { provider: "opencode", model: "qwen4-max" },
      { provider: "opencode", model: "kimi-k3.1-pro" },
      { provider: "opencode", model: "mimo-v2.6-pro" },
      ...legacyHard.flatMap((route) =>
        route.provider === "openrouter" && route.model === "openrouter/free"
          ? [{ provider: "openrouter", model: "google/gemma-4-31b-it:free" }]
          : [route],
      ),
    ];
    expect(modelRoutes("hard", "auto")).toEqual(expectedHard);
  });

  it("keeps provider overrides and the local fallback", () => {
    expect(modelRoutes("cheap", "opencode")).toEqual([
      { provider: "opencode", model: "mimo-v2.6-flash" },
      { provider: "ollama" },
    ]);
    expect(modelRoutes("standard", "gemini")).toEqual([
      { provider: "gemini", model: "gemini-3.8-flash" },
      { provider: "ollama" },
    ]);
    expect(modelRoutes("hard", "anthropic")).toEqual([
      { provider: "anthropic", model: "claude-sonnet-5-5" },
      { provider: "ollama" },
    ]);
    expect(modelRoutes("cheap", "openrouter")).toEqual([
      { provider: "openrouter", model: "recursive/flint-v1.1:free" },
      { provider: "ollama" },
    ]);
    expect(modelRoutes("hard", "ollama")).toEqual([{ provider: "ollama" }]);
    expect(modelRoutes("cheap", "openai")).toEqual([
      { provider: "openai" },
      { provider: "ollama" },
    ]);
  });
});

describe("catalogue pricing equivalence", () => {
  it("keeps provider defaults matching the legacy fixture except openrouter default model", () => {
    const legacyDefaults = Object.fromEntries(
      legacyJson.providers.map(({ id, model, baseUrl }) => [id, { model, baseUrl }]),
    );
    // openrouter default model changed from openrouter/free to recursive/flint-v1.1:free
    expect(providerDefaults).toEqual({
      ...legacyDefaults,
      openrouter: { model: "recursive/flint-v1.1:free", baseUrl: "https://openrouter.ai/api/v1" },
    });
  });

  it("keeps the legacy price table and prices the new Go routes at the Go rate", () => {
    const legacyKeys = legacyJson.pricing
      .filter(({ provider, model }) => !(provider === "openrouter" && model === "openrouter/free"))
      .map(({ provider, model }) => `${provider}:${model}`);
    expect(Object.keys(MODEL_PRICING).sort()).toEqual(
      [
        ...legacyKeys,
        "opencode:qwen4-max",
        "opencode:kimi-k3.1-pro",
        "openrouter:recursive/flint-v1.1:free",
        "openrouter:google/gemma-4-26b-a4b-it:free",
        "openrouter:google/gemma-4-31b-it:free",
      ].sort(),
    );
    for (const { provider, model, input, output } of legacyJson.pricing) {
      if (provider === "openrouter" && model === "openrouter/free") continue;
      expect(MODEL_PRICING[`${provider}:${model}`]).toEqual({ input, output });
      expect(estimatedCost(provider, model, 1000, 1000)).toBeCloseTo((input + output) / 1000);
    }
    // Go subscription routes cost no additional cash spend, matching every
    // other opencode route. Go allowance rates live in the reviewed candidate
    // metadata, not in the cash budget price table.
    for (const model of ["qwen4-max", "kimi-k3.1-pro"]) {
      expect(MODEL_PRICING[`opencode:${model}`]).toEqual({ input: 0, output: 0 });
      expect(estimatedCost("opencode", model, 1_000_000, 1_000_000)).toBe(0);
    }
    // New explicit OpenRouter free models (zero cash price).
    for (const model of [
      "recursive/flint-v1.1:free",
      "google/gemma-4-26b-a4b-it:free",
      "google/gemma-4-31b-it:free",
    ]) {
      expect(MODEL_PRICING[`openrouter:${model}`]).toEqual({ input: 0, output: 0 });
      expect(estimatedCost("openrouter", model, 1_000_000, 1_000_000)).toBe(0);
    }
  });

  it("keeps Haiku long-context and Gemini scheduled prices", () => {
    expect(estimatedCost("anthropic", "claude-haiku-5-5", 100_000, 1000)).toBeCloseTo(0.0105);
    expect(estimatedCost("anthropic", "claude-haiku-5-5", 100_001, 1000)).toBeCloseTo(0.0525005);
    expect(
      estimatedCost(
        "gemini",
        "gemini-3.8-flash",
        1_000_000,
        1_000_000,
        new Date("2026-12-31T23:59:59.999Z"),
      ),
    ).toBe(4.5);
    expect(
      estimatedCost(
        "gemini",
        "gemini-3.8-flash",
        1_000_000,
        1_000_000,
        new Date("2027-01-01T00:00:00.000Z"),
      ),
    ).toBe(9);
  });

  it("keeps Ollama free and rejects unknown prices", () => {
    vi.stubEnv("LLM_INPUT_USD_PER_MILLION", "");
    vi.stubEnv("LLM_OUTPUT_USD_PER_MILLION", "");
    expect(estimatedCost("ollama", "any", 1_000_000, 1_000_000)).toBe(0);
    expect(estimatedCost("openai", "unknown", 1, 1)).toBeUndefined();
  });

  it("keeps manually supplied pricing working for overrides", () => {
    vi.stubEnv("LLM_INPUT_USD_PER_MILLION", "1.25");
    vi.stubEnv("LLM_OUTPUT_USD_PER_MILLION", "3.5");
    expect(estimatedCost("openai", "gpt-4.1-mini", 1_000_000, 1_000_000)).toBe(4.75);
    expect(modelRoutes("hard", "openai")).toEqual([{ provider: "openai" }, { provider: "ollama" }]);
  });
});
