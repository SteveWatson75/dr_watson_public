import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverFreeEndpoints,
  filterByPrivacy,
  filterByCapabilities,
  selectDiverseShortlist,
  fetchOpenRouterCatalogue,
  fetchOpenRouterEndpoints,
  OPENROUTER_MODELS_URL,
  type DiscoveredEndpoint,
} from "./openrouter-discovery.js";

// Use loose typing for mocks to avoid TS errors with test fixtures
const mockCatalogue: any = {
  object: "list",
  data: [
    {
      id: "google/gemma-4-26b-a4b-it:free",
      name: "Gemma 4 26B (free)",
      description: "Google Gemma model",
      pricing: { prompt: 0, completion: 0 },
      context_length: 8192,
      architecture: { modality: "text", tokenizer: "gemma" },
      supported_parameters: ["tools", "response_format"],
    },
    {
      id: "nvidia/nemotron-3-ultra-550b-a55b:free",
      name: "Nemotron 3 Ultra (free)",
      description: "NVIDIA Nemotron model",
      pricing: { prompt: 0, completion: 0 },
      context_length: 4096,
      architecture: { modality: "text", tokenizer: "nemotron" },
      supported_parameters: ["tools"],
    },
    {
      id: "paid-model",
      name: "Paid Model",
      description: "A paid model",
      pricing: { prompt: 1, completion: 2 },
      context_length: 4096,
      architecture: { modality: "text", tokenizer: "paid" },
      supported_parameters: [],
    },
  ],
};

const mockGemmaEndpoints: any = {
  object: "list",
  data: {
    endpoints: [
      {
        id: "google-ai-studio-gemma-26b",
        name: "Google AI Studio",
        provider_name: "Google AI Studio",
        model_name: "google/gemma-4-26b-a4b-it:free",
        pricing: { prompt: 0, completion: 0 },
        context_length: 8192,
        max_completion_tokens: 4096,
        is_moderated: false,
        data_policy: "safety_retention",
      },
    ],
  },
};

const mockNemotronEndpoints: any = {
  object: "list",
  data: {
    endpoints: [
      {
        id: "nvidia-nemotron-zdr",
        name: "NVIDIA ZDR",
        provider_name: "NVIDIA",
        model_name: "nvidia/nemotron-3-ultra-550b-a55b:free",
        pricing: { prompt: 0, completion: 0 },
        context_length: 4096,
        max_completion_tokens: 2048,
        is_moderated: false,
        data_policy: "zdr",
      },
      {
        id: "nvidia-nemotron-training",
        name: "NVIDIA Training",
        provider_name: "NVIDIA",
        model_name: "nvidia/nemotron-3-ultra-550b-a55b:free",
        pricing: { prompt: 0, completion: 0 },
        context_length: 4096,
        max_completion_tokens: 2048,
        is_moderated: false,
        data_policy: "retention_training",
      },
    ],
  },
};

const mockPaidEndpoints: any = {
  object: "list",
  data: {
    endpoints: [
      {
        id: "paid-endpoint",
        name: "Paid Endpoint",
        provider_name: "Paid Provider",
        model_name: "paid-model",
        pricing: { prompt: 1, completion: 2 },
        context_length: 4096,
        max_completion_tokens: 2048,
        is_moderated: false,
        data_policy: "zdr",
      },
    ],
  },
};

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function setupMockFetch(responses: Map<string, any>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    // Sort patterns by length (longest first) to match more specific patterns first
    const sortedPatterns = Array.from(responses.entries()).sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [pattern, response] of sortedPatterns) {
      if (url.includes(pattern)) {
        return new Response(JSON.stringify(response), {
          headers: { "content-type": "application/json" },
        });
      }
    }
    // Default fallback for unmocked URLs
    return new Response(JSON.stringify({ error: "Not mocked", url }), { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("OpenRouter discovery", () => {
  it("fetchOpenRouterCatalogue validates response structure", async () => {
    setupMockFetch(new Map([[OPENROUTER_MODELS_URL, mockCatalogue]]));
    const catalogue = await fetchOpenRouterCatalogue();
    expect(catalogue.data).toHaveLength(3);
    expect(catalogue.data[0]!.id).toBe("google/gemma-4-26b-a4b-it:free");
  });

  it("fetchOpenRouterCatalogue rejects malformed response", async () => {
    setupMockFetch(new Map([[OPENROUTER_MODELS_URL, { object: "list", data: "not-array" }]]));
    await expect(fetchOpenRouterCatalogue()).rejects.toThrow("no model data array");
  });

  it("fetchOpenRouterEndpoints validates response structure", async () => {
    const fetch = setupMockFetch(
      new Map([["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints]]),
    );
    const endpoints = await fetchOpenRouterEndpoints("google/gemma-4-26b-a4b-it:free");
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]!.provider_name).toBe("Google AI Studio");
    expect(endpoints[0]!.data_policy).toBe("safety_retention");
    // Debug: check what URL was called
    expect(fetch).toHaveBeenCalled();
    const calledUrl = fetch.mock.calls[0]![0];
    expect(String(calledUrl)).toContain("google%2Fgemma-4-26b-a4b-it%3Afree/endpoints");
  });

  it("fetchOpenRouterEndpoints rejects malformed response", async () => {
    setupMockFetch(new Map([["/endpoints", { object: "list", data: {} }]]));
    await expect(fetchOpenRouterEndpoints("model")).rejects.toThrow("no endpoints array");
  });

  it("discoverFreeEndpoints filters to free models and endpoints only", async () => {
    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, mockCatalogue],
        ["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints],
        ["/models/nvidia%2Fnemotron-3-ultra-550b-a55b%3Afree/endpoints", mockNemotronEndpoints],
        ["/models/paid-model/endpoints", mockPaidEndpoints],
      ]),
    );

    const result = await discoverFreeEndpoints();

    // Should have 2 providers (Google AI Studio, NVIDIA)
    expect(result.size).toBe(2);
    expect(result.has("Google AI Studio")).toBe(true);
    expect(result.has("NVIDIA")).toBe(true);

    // Paid model should be excluded (non-zero pricing)
    expect(result.has("Paid Provider")).toBe(false);

    // Nemotron should have both free endpoints discovered (privacy filtering separate)
    const nemotronEndpoints = result.get("NVIDIA")!;
    expect(nemotronEndpoints.length).toBe(2);
  });

  it("filterByPrivacy enforces ZDR requirement and Safety Retention exception", async () => {
    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, mockCatalogue],
        ["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints],
        ["/models/nvidia%2Fnemotron-3-ultra-550b-a55b%3Afree/endpoints", mockNemotronEndpoints],
      ]),
    );

    const discovered = await discoverFreeEndpoints();
    const filtered = filterByPrivacy(discovered);

    // Google AI Studio: Safety Retention allowed for authorized Gemma
    expect(filtered.has("Google AI Studio")).toBe(true);
    expect(filtered.get("Google AI Studio")![0]!.dataPolicy).toBe("safety_retention");

    // NVIDIA: Only ZDR endpoint allowed, training endpoint excluded
    expect(filtered.has("NVIDIA")).toBe(true);
    const nemotronFiltered = filtered.get("NVIDIA")!;
    expect(nemotronFiltered.length).toBe(1);
    expect(nemotronFiltered[0]!.dataPolicy).toBe("zdr");
  });

  it("filterByPrivacy rejects Safety Retention for unauthorized models", async () => {
    const unauthorizedCatalogue = {
      ...mockCatalogue,
      data: [
        {
          ...mockCatalogue.data[1],
          id: "unauthorized/model:free",
        },
      ],
    };
    const unauthorizedEndpoints = {
      ...mockNemotronEndpoints,
      data: {
        endpoints: [
          {
            ...mockNemotronEndpoints.data.endpoints[0],
            model_name: "unauthorized/model:free",
            data_policy: "safety_retention",
          },
        ],
      },
    };

    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, unauthorizedCatalogue],
        ["/models/unauthorized%2Fmodel%3Afree/endpoints", unauthorizedEndpoints],
      ]),
    );

    const discovered = await discoverFreeEndpoints();
    const filtered = filterByPrivacy(discovered);

    // Unauthorized Safety Retention should be excluded
    expect(filtered.size).toBe(0);
  });

  it("filterByCapabilities filters by tool and structured output support", async () => {
    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, mockCatalogue],
        ["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints],
        ["/models/nvidia%2Fnemotron-3-ultra-550b-a55b%3Afree/endpoints", mockNemotronEndpoints],
      ]),
    );

    const discovered = await discoverFreeEndpoints();
    const privacyFiltered = filterByPrivacy(discovered);

    // Require tools: both support tools
    const toolsFiltered = filterByCapabilities(privacyFiltered, true, false);
    expect(toolsFiltered.size).toBe(2);

    // Require structured output: only Gemma supports it
    const structuredFiltered = filterByCapabilities(privacyFiltered, false, true);
    expect(structuredFiltered.size).toBe(1);
    expect(structuredFiltered.has("Google AI Studio")).toBe(true);

    // Require both: only Gemma
    const bothFiltered = filterByCapabilities(privacyFiltered, true, true);
    expect(bothFiltered.size).toBe(1);
    expect(bothFiltered.has("Google AI Studio")).toBe(true);
  });

  it("selectDiverseShortlist prefers multiple providers and capability coverage", async () => {
    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, mockCatalogue],
        ["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints],
        ["/models/nvidia%2Fnemotron-3-ultra-550b-a55b%3Afree/endpoints", mockNemotronEndpoints],
      ]),
    );

    const discovered = await discoverFreeEndpoints();
    const privacyFiltered = filterByPrivacy(discovered);
    const shortlist = selectDiverseShortlist(privacyFiltered);

    // Should select from both providers (max 1 per provider, max 6 total)
    expect(shortlist.length).toBe(2);
    const providers = new Set(shortlist.map((ep) => ep.providerName));
    expect(providers.size).toBe(2);
    expect(providers.has("Google AI Studio")).toBe(true);
    expect(providers.has("NVIDIA")).toBe(true);

    // Gemma should be first (higher capability score: tools + structured output)
    expect(shortlist[0]!.modelId).toBe("google/gemma-4-26b-a4b-it:free");
    expect(shortlist[1]!.modelId).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("selectDiverseShortlist respects maxPerProvider and maxTotal limits", async () => {
    // Create a catalogue with multiple endpoints per provider
    const multiEndpointCatalogue = {
      ...mockCatalogue,
      data: [
        mockCatalogue.data[0],
        mockCatalogue.data[1],
        { ...mockCatalogue.data[1], id: "provider2/model-a:free", name: "Provider2 Model A" },
        { ...mockCatalogue.data[1], id: "provider2/model-b:free", name: "Provider2 Model B" },
        { ...mockCatalogue.data[1], id: "provider3/model:free", name: "Provider3 Model" },
      ],
    };
    const multiEndpoints = {
      object: "list",
      data: {
        endpoints: [
          {
            ...mockNemotronEndpoints.data.endpoints[0],
            model_name: "provider2/model-a:free",
            provider_name: "Provider2",
          },
          {
            ...mockNemotronEndpoints.data.endpoints[0],
            model_name: "provider2/model-b:free",
            provider_name: "Provider2",
          },
          {
            ...mockNemotronEndpoints.data.endpoints[0],
            model_name: "provider3/model:free",
            provider_name: "Provider3",
          },
        ],
      },
    };

    const fetch = setupMockFetch(
      new Map([
        [OPENROUTER_MODELS_URL, multiEndpointCatalogue],
        ["/models/google%2Fgemma-4-26b-a4b-it%3Afree/endpoints", mockGemmaEndpoints],
        ["/models/provider2%2Fmodel-a%3Afree/endpoints", multiEndpoints],
        ["/models/provider2%2Fmodel-b%3Afree/endpoints", multiEndpoints],
        ["/models/provider3%2Fmodel%3Afree/endpoints", multiEndpoints],
      ]),
    );

    const discovered = await discoverFreeEndpoints();
    const privacyFiltered = filterByPrivacy(discovered);

    // maxPerProvider=1, maxTotal=3
    const shortlist = selectDiverseShortlist(privacyFiltered, 1, 3);
    expect(shortlist.length).toBe(3);
    const providers = new Set(shortlist.map((ep) => ep.providerName));
    expect(providers.size).toBe(3);

    // maxPerProvider=2, maxTotal=3 - should get 2 from Provider2
    const shortlist2 = selectDiverseShortlist(privacyFiltered, 2, 3);
    expect(shortlist2.length).toBe(3);
    const provider2Count = shortlist2.filter((ep) => ep.providerName === "Provider2").length;
    expect(provider2Count).toBe(2);
  });
});
