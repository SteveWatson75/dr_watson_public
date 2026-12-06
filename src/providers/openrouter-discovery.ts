import { providerApiKey } from "../config.js";

// OpenRouter public model catalogue endpoint
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

export interface OpenRouterModelRaw {
  id: string;
  name: string;
  description: string;
  pricing: {
    prompt: number;
    completion: number;
    request?: number;
    image?: number;
  };
  context_length: number;
  architecture: {
    modality: string;
    tokenizer: string;
    instruct_type?: string;
  };
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
    is_moderated?: boolean;
  };
  per_request_limits?: unknown;
  supported_parameters?: string[];
  [key: string]: unknown;
}

export interface OpenRouterCatalogueRaw {
  object: "list";
  data: OpenRouterModelRaw[];
}

export interface OpenRouterEndpointRaw {
  id: string;
  name: string;
  provider_name: string;
  model_name: string;
  pricing: {
    prompt: number;
    completion: number;
  };
  context_length: number;
  max_completion_tokens: number;
  is_moderated: boolean;
  data_policy: "zdr" | "safety_retention" | "retention_training";
  quantization?: string;
  uptime?: number;
  latency?: number;
  throughput?: number;
  [key: string]: unknown;
}

export interface OpenRouterEndpointsRaw {
  object: "list";
  data: {
    endpoints: OpenRouterEndpointRaw[];
  };
}

export interface DiscoveredEndpoint {
  modelId: string;
  modelName: string;
  endpointId: string;
  endpointName: string;
  providerName: string;
  inputPrice: number;
  outputPrice: number;
  contextLength: number;
  maxOutputTokens: number;
  dataPolicy: "zdr" | "safety_retention" | "retention_training";
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  quantization?: string;
  uptime?: number;
  latency?: number;
  throughput?: number;
  evidenceSource: "openrouter-api";
  evidenceDate: string;
}

export interface FetchOpenRouterOptions {
  apiKey?: string;
  fetchFn?: typeof fetch;
}

/**
 * Fetch the current OpenRouter model catalogue.
 * This is observational discovery only - does not approve models for production.
 */
export async function fetchOpenRouterCatalogue(
  options: FetchOpenRouterOptions = {},
): Promise<OpenRouterCatalogueRaw> {
  const { apiKey = providerApiKey("openrouter"), fetchFn = globalThis.fetch } = options;
  if (!apiKey) {
    throw new Error("OpenRouter API key not available");
  }
  const response = await fetchFn(OPENROUTER_MODELS_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": "dr-watson/0.1.0",
    },
  });
  if (!response.ok) {
    throw new Error(
      `OpenRouter catalogue request failed: ${response.status} ${response.statusText}`,
    );
  }
  const json = (await response.json()) as unknown;
  return validateCatalogue(json);
}

function validateCatalogue(json: unknown): OpenRouterCatalogueRaw {
  if (!json || typeof json !== "object") {
    throw new Error("OpenRouter catalogue response is not an object.");
  }
  const raw = json as { object?: unknown; data?: unknown };
  if (raw.object !== "list") {
    throw new Error("OpenRouter catalogue response is not a model list.");
  }
  if (!Array.isArray(raw.data)) {
    throw new Error("OpenRouter catalogue response has no model data array.");
  }
  return raw as OpenRouterCatalogueRaw;
}

/**
 * Fetch endpoint details for a specific model.
 */
export async function fetchOpenRouterEndpoints(
  modelId: string,
  options: FetchOpenRouterOptions = {},
): Promise<OpenRouterEndpointRaw[]> {
  const { apiKey = providerApiKey("openrouter"), fetchFn = globalThis.fetch } = options;
  if (!apiKey) {
    throw new Error("OpenRouter API key not available");
  }
  const response = await fetchFn(
    `https://openrouter.ai/api/v1/models/${encodeURIComponent(modelId)}/endpoints`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "dr-watson/0.1.0",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `OpenRouter endpoints request failed: ${response.status} ${response.statusText}`,
    );
  }
  const json = (await response.json()) as unknown;
  return validateEndpoints(json);
}

function validateEndpoints(json: unknown): OpenRouterEndpointRaw[] {
  if (!json || typeof json !== "object") {
    throw new Error("OpenRouter endpoints response is not an object.");
  }
  const raw = json as { object?: unknown; data?: { endpoints?: unknown } };
  if (raw.object !== "list") {
    throw new Error("OpenRouter endpoints response is not a list.");
  }
  if (!raw.data?.endpoints || !Array.isArray(raw.data.endpoints)) {
    throw new Error("OpenRouter endpoints response has no endpoints array.");
  }
  return raw.data.endpoints as OpenRouterEndpointRaw[];
}

/**
 * Discover all free endpoints from OpenRouter, grouped by inference provider.
 * This implements the endpoint-first selection funnel:
 * 1. Discover current free endpoints
 * 2. Establish privacy eligibility (ZDR or authorized Safety Retention)
 * 3. Establish zero-cost eligibility
 * 4. Establish required capabilities
 * 5. (Availability probing done separately at evaluation time)
 *
 * Returns endpoints that pass privacy and pricing gates, grouped by inference provider.
 */
export async function discoverFreeEndpoints(
  options: FetchOpenRouterOptions = {},
): Promise<Map<string, DiscoveredEndpoint[]>> {
  const catalogue = await fetchOpenRouterCatalogue(options);
  const now = new Date().toISOString();
  const endpointsByProvider = new Map<string, DiscoveredEndpoint[]>();

  for (const model of catalogue.data) {
    // Only consider free models (zero prompt and completion pricing)
    if (model.pricing.prompt !== 0 || model.pricing.completion !== 0) {
      continue;
    }

    try {
      const endpoints = await fetchOpenRouterEndpoints(model.id, options);

      for (const endpoint of endpoints) {
        // Only consider free endpoints
        if (endpoint.pricing.prompt !== 0 || endpoint.pricing.completion !== 0) {
          continue;
        }

        // Determine capability support from model metadata
        const supportsTools = model.supported_parameters?.includes("tools") ?? false;
        const supportsStructuredOutput =
          model.supported_parameters?.includes("response_format") ??
          model.supported_parameters?.includes("json_schema") ??
          false;

        const discovered: DiscoveredEndpoint = {
          modelId: model.id,
          modelName: model.name,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          providerName: endpoint.provider_name,
          inputPrice: endpoint.pricing.prompt,
          outputPrice: endpoint.pricing.completion,
          contextLength: endpoint.context_length,
          maxOutputTokens: endpoint.max_completion_tokens,
          dataPolicy: endpoint.data_policy,
          supportsTools,
          supportsStructuredOutput,
          quantization: endpoint.quantization,
          uptime: endpoint.uptime,
          latency: endpoint.latency,
          throughput: endpoint.throughput,
          evidenceSource: "openrouter-api",
          evidenceDate: now,
        };

        // Group by inference provider
        const existing = endpointsByProvider.get(endpoint.provider_name) ?? [];
        existing.push(discovered);
        endpointsByProvider.set(endpoint.provider_name, existing);
      }
    } catch {
      // Skip models where endpoint discovery fails
      continue;
    }
  }

  return endpointsByProvider;
}

/**
 * Filter discovered endpoints by privacy eligibility.
 * - ZDR endpoints: always eligible
 * - Safety Retention endpoints: only eligible for owner-authorized Gemma models
 * - Retention & Training endpoints: never eligible
 */
export function filterByPrivacy(
  endpointsByProvider: Map<string, DiscoveredEndpoint[]>,
  authorizedGemmaModels: Set<string> = new Set([
    "google/gemma-4-26b-a4b-it:free",
    "google/gemma-4-31b-it:free",
  ]),
): Map<string, DiscoveredEndpoint[]> {
  const result = new Map<string, DiscoveredEndpoint[]>();

  for (const [provider, endpoints] of endpointsByProvider) {
    const eligible = endpoints.filter((ep) => {
      if (ep.dataPolicy === "zdr") return true;
      if (ep.dataPolicy === "safety_retention" && authorizedGemmaModels.has(ep.modelId))
        return true;
      return false;
    });
    if (eligible.length > 0) {
      result.set(provider, eligible);
    }
  }

  return result;
}

/**
 * Filter discovered endpoints by capability requirements.
 */
export function filterByCapabilities(
  endpointsByProvider: Map<string, DiscoveredEndpoint[]>,
  requireTools: boolean = false,
  requireStructuredOutput: boolean = false,
): Map<string, DiscoveredEndpoint[]> {
  const result = new Map<string, DiscoveredEndpoint[]>();

  for (const [provider, endpoints] of endpointsByProvider) {
    const eligible = endpoints.filter((ep) => {
      if (requireTools && !ep.supportsTools) return false;
      if (requireStructuredOutput && !ep.supportsStructuredOutput) return false;
      return true;
    });
    if (eligible.length > 0) {
      result.set(provider, eligible);
    }
  }

  return result;
}

/**
 * Select a diverse shortlist covering multiple inference providers.
 * Prefers one model per provider, prioritizing by capability coverage.
 */
export function selectDiverseShortlist(
  endpointsByProvider: Map<string, DiscoveredEndpoint[]>,
  maxPerProvider: number = 1,
  maxTotal: number = 6,
): DiscoveredEndpoint[] {
  const shortlist: DiscoveredEndpoint[] = [];

  // Sort providers by number of eligible endpoints (more options = more reliable)
  const providers = Array.from(endpointsByProvider.entries()).sort(
    (a, b) => b[1].length - a[1].length,
  );

  for (const [provider, endpoints] of providers) {
    if (shortlist.length >= maxTotal) break;

    // Sort endpoints by capability score (tools + structured output)
    const sorted = endpoints
      .map((ep) => ({
        ...ep,
        capabilityScore: (ep.supportsTools ? 1 : 0) + (ep.supportsStructuredOutput ? 1 : 0),
      }))
      .sort((a, b) => b.capabilityScore - a.capabilityScore);

    for (let i = 0; i < Math.min(maxPerProvider, sorted.length); i++) {
      if (shortlist.length >= maxTotal) break;
      const endpoint = sorted[i];
      if (endpoint) {
        // Remove the temporary capabilityScore property
        const { capabilityScore, ...cleanEndpoint } = endpoint;
        shortlist.push(cleanEndpoint);
      }
    }
  }

  return shortlist;
}
