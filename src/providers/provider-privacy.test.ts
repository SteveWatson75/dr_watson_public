import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Usage,
  setTracingDisabled,
  withTrace,
  type Model,
  type ModelRequest,
} from "@openai/agents";
import { BudgetLedger } from "../budget.js";
import { config } from "../config.js";
import { guardedModel, type ModelFactory } from "./provider.js";
import { modelRoutes } from "../routing/provider-chain.js";
import { candidateCatalogue, productionPrivacyEligibility } from "./model-policy.js";

setTracingDisabled(true);
const request: ModelRequest = {
  input: "Synthetic test",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
};
const originalConfig = { ...config };
let ledger: BudgetLedger;
function fakeModel(): Model {
  return {
    getResponse: vi.fn(async () => ({
      usage: new Usage({ requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      output: [],
    })),
    async *getStreamedResponse() {
      throw new Error("unused");
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T23:59:59.999Z"));
  for (const provider of ["OPENCODE", "OPENROUTER", "ANTHROPIC", "GEMINI"])
    vi.stubEnv(`${provider}_API_KEY`, "test-key");
  ledger = new BudgetLedger(":memory:");
});
afterEach(() => {
  ledger.close();
  Object.assign(config, originalConfig);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("production privacy expiry", () => {
  it("blocks an Iceman manual override before provider construction or budget reservation", async () => {
    Object.assign(config, { provider: "opencode", model: "iceman-contributor-free" });
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const reserve = vi.spyOn(ledger, "reserve");
    const warn = vi.fn();
    await guardedModel(
      [{ provider: "opencode", model: "mimo-v2.6-flash" }, { provider: "ollama" }],
      ledger,
      factory,
      warn,
    ).getResponse(request);
    expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "ollama" });
    expect(reserve.mock.calls.map(([provider]) => provider)).toEqual(["ollama"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("requires training on request data"));
  });

  it("permits a reviewed manual override without changing its requested model", async () => {
    Object.assign(config, { provider: "opencode", model: "mimo-v2.6-pro" });
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const reserve = vi.spyOn(ledger, "reserve");
    await guardedModel(
      [{ provider: "opencode" }, { provider: "ollama" }],
      ledger,
      factory,
      vi.fn(),
    ).getResponse(request);
    expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "opencode" });
    expect(reserve).toHaveBeenCalledWith("opencode", "mimo-v2.6-pro", 0);
    expect(productionPrivacyEligibility("opencode", "mimo-v2.6-pro")).toEqual({
      eligible: true,
      reviewed: true,
    });
  });

  it("explicitly preserves unreviewed manual models with a warning and existing pricing requirements", async () => {
    Object.assign(config, { provider: "opencode", model: "owner-manual-model" });
    vi.stubEnv("LLM_INPUT_USD_PER_MILLION", "0");
    vi.stubEnv("LLM_OUTPUT_USD_PER_MILLION", "0");
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const warn = vi.fn();
    await guardedModel(
      [{ provider: "opencode" }, { provider: "ollama" }],
      ledger,
      factory,
      warn,
    ).getResponse(request);
    expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "opencode" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("has no reviewed privacy policy"));
    expect(productionPrivacyEligibility("opencode", "owner-manual-model")).toEqual({
      eligible: true,
      reviewed: false,
    });
  });

  it.each(["training", "blocked"] as const)(
    "rechecks %s restrictions immediately before invocation",
    async (restriction) => {
      const policy = candidateCatalogue.candidates.find(
        (candidate) => candidate.id === "mimo-v2.6-pro",
      )!;
      const original = { ...policy };
      const prohibited = fakeModel();
      const fallback = fakeModel();
      const factory = vi.fn<ModelFactory>(async (route) => {
        if (route.provider === "opencode") {
          if (restriction === "training") policy.training = "yes";
          else policy.blocked = true;
          return prohibited;
        }
        return fallback;
      });
      try {
        await guardedModel(
          [{ provider: "opencode", model: policy.id }, { provider: "ollama" }],
          ledger,
          factory,
          vi.fn(),
        ).getResponse(request);
        expect(prohibited.getResponse).not.toHaveBeenCalled();
        expect(fallback.getResponse).toHaveBeenCalledOnce();
        // A subsequent request must skip even provider construction.
        factory.mockClear();
        await guardedModel(
          [{ provider: "opencode", model: policy.id }, { provider: "ollama" }],
          ledger,
          factory,
          vi.fn(),
        ).getResponse(request);
        expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "ollama" });
      } finally {
        delete policy.blocked;
        Object.assign(policy, original);
      }
    },
  );

  it("treats DeepSeek's reviewed approval as valid through 2026-11-30 UTC and expired from 2026-12-01", () => {
    expect(
      productionPrivacyEligibility(
        "opencode",
        "deepseek-v4.1-flash",
        new Date("2026-11-30T23:59:59.999Z"),
      ),
    ).toEqual({ eligible: true, reviewed: true });
    expect(
      productionPrivacyEligibility(
        "opencode",
        "deepseek-v4-pro",
        new Date("2026-11-30T23:59:59.999Z"),
      ),
    ).toEqual({ eligible: true, reviewed: true });
    expect(
      productionPrivacyEligibility(
        "opencode",
        "deepseek-v4.1-flash",
        new Date("2026-12-01T00:00:00.000Z"),
      ),
    ).toEqual({
      eligible: false,
      reviewed: true,
      reason: "privacy approval expired after 2026-11-30",
    });
    expect(
      productionPrivacyEligibility(
        "opencode",
        "deepseek-v4-pro",
        new Date("2026-12-01T00:00:00.000Z"),
      ),
    ).toEqual({
      eligible: false,
      reviewed: true,
      reason: "privacy approval expired after 2026-11-30",
    });
  });

  it("uses the standard DeepSeek fallback before expiry and skips to Kimi K2.7 Code after it", async () => {
    const factory = vi.fn<ModelFactory>(async (route) => {
      if (route.model === "mimo-v2.6-pro")
        throw Object.assign(new Error("unavailable"), { status: 503 });
      return fakeModel();
    });
    const warn = vi.fn();
    const model = guardedModel(modelRoutes("standard", "auto"), ledger, factory, warn);
    await model.getResponse(request);
    expect(factory.mock.calls.map(([route]) => route.model)).toEqual([
      "mimo-v2.6-pro",
      "deepseek-v4.1-flash",
    ]);
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
    factory.mockClear();
    await model.getResponse(request);
    expect(factory.mock.calls.map(([route]) => route.model)).toEqual([
      "mimo-v2.6-pro",
      "kimi-k2.7-code",
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("privacy approval expired after 2026-11-30"),
    );
  });

  it.each(["deepseek-v4.1-flash", "deepseek-v4-pro"])(
    "rechecks %s on each call and skips it after UTC expiry",
    async (id) => {
      const primary = { provider: "opencode", model: id } as const;
      const fallback = { provider: "opencode", model: "mimo-v2.6-pro" } as const;
      const factory = vi.fn<ModelFactory>(async () => fakeModel());
      const reserve = vi.spyOn(ledger, "reserve");
      const warn = vi.fn();
      const model = guardedModel(
        [primary, fallback, { provider: "ollama" }],
        ledger,
        factory,
        warn,
      );
      await model.getResponse(request);
      expect(factory).toHaveBeenCalledExactlyOnceWith(primary);
      vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
      await model.getResponse(request);
      expect(factory.mock.calls.map(([route]) => route)).toEqual([primary, fallback]);
      expect(reserve.mock.calls.map(([provider, model]) => `${provider}:${model}`)).toEqual([
        `opencode:${id}`,
        "opencode:mimo-v2.6-pro",
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("privacy approval expired after 2026-11-30"),
      );
    },
  );

  it.each(["cheap", "standard", "hard"] as const)(
    "preserves remaining %s fallback order through Ollama",
    async (tier) => {
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
      const routes = modelRoutes(tier, "auto");
      const factory = vi.fn<ModelFactory>(async (route) => {
        if (route.provider !== "ollama")
          throw Object.assign(new Error("unavailable"), { status: 503 });
        return fakeModel();
      });
      await guardedModel(routes, ledger, factory, vi.fn()).getResponse(request);
      expect(factory.mock.calls.map(([route]) => route)).toEqual(
        routes.filter(
          (route) =>
            route.provider !== "opencode" ||
            !["deepseek-v4.1-flash", "deepseek-v4-pro"].includes(route.model ?? ""),
        ),
      );
    },
  );

  it("checks resolved default and explicit override models rather than only the route label", async () => {
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    await guardedModel(
      [{ provider: "opencode" }, { provider: "ollama" }],
      ledger,
      factory,
      vi.fn(),
    ).getResponse(request);
    Object.assign(config, { provider: "opencode", model: "deepseek-v4-pro" });
    await guardedModel(
      [{ provider: "opencode", model: "mimo-v2.6-flash" }, { provider: "ollama" }],
      ledger,
      factory,
      vi.fn(),
    ).getResponse(request);
    expect(factory.mock.calls.map(([route]) => route)).toEqual([
      { provider: "ollama" },
      { provider: "ollama" },
    ]);
  });

  it("does not invoke a model if initialization crosses the approval deadline", async () => {
    const expired = fakeModel();
    const fallback = fakeModel();
    const factory = vi.fn<ModelFactory>(async (route) => {
      if (route.model === "deepseek-v4-pro") {
        vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
        return expired;
      }
      return fallback;
    });
    await guardedModel(
      [{ provider: "opencode", model: "deepseek-v4-pro" }, { provider: "ollama" }],
      ledger,
      factory,
      vi.fn(),
    ).getResponse(request);
    expect(expired.getResponse).not.toHaveBeenCalled();
    expect(fallback.getResponse).toHaveBeenCalledOnce();
  });

  it("fails closed without constructing a provider or reserving budget when no allowed route remains", async () => {
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const reserve = vi.spyOn(ledger, "reserve");
    await expect(
      guardedModel(
        [{ provider: "opencode", model: "deepseek-v4-pro" }],
        ledger,
        factory,
        vi.fn(),
      ).getResponse(request),
    ).rejects.toThrow("privacy approval expired");
    expect(factory).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe("OpenRouter production privacy and transport", () => {
  const gemma = "google/gemma-4-26b-a4b-it:free";

  function openRouterResponse() {
    return {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: "served-model",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  }

  function mockTransport() {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(openRouterResponse()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return captured;
  }

  function zdrCandidate() {
    return {
      id: "example/zdr-free",
      provider: "openrouter" as const,
      tiers: ["cheap" as const],
      training: "not-used" as const,
      retentionDays: 0,
      restrictions: "Synthetic reviewed ZDR candidate for transport tests",
      evidenceCheckedAt: "2026-11-16",
      input: 0,
      output: 0,
    };
  }

  it("blocks an explicitly prohibited OpenRouter candidate before provider construction", async () => {
    const policy = candidateCatalogue.candidates.find((candidate) => candidate.id === gemma)!;
    policy.blocked = true;
    try {
      const factory = vi.fn<ModelFactory>(async () => fakeModel());
      const reserve = vi.spyOn(ledger, "reserve");
      const warn = vi.fn();
      await guardedModel(
        [{ provider: "openrouter", model: gemma }, { provider: "ollama" }],
        ledger,
        factory,
        warn,
      ).getResponse(request);
      expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "ollama" });
      expect(reserve.mock.calls.map(([provider]) => provider)).toEqual(["ollama"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("privacy policy blocked"));
    } finally {
      delete policy.blocked;
    }
  });

  it("blocks an expired OpenRouter privacy approval before provider construction", async () => {
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const reserve = vi.spyOn(ledger, "reserve");
    const warn = vi.fn();
    await guardedModel(
      [{ provider: "openrouter", model: gemma }, { provider: "ollama" }],
      ledger,
      factory,
      warn,
    ).getResponse(request);
    expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "ollama" });
    expect(reserve.mock.calls.map(([provider]) => provider)).toEqual(["ollama"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("privacy approval expired after 2026-12-05"),
    );
  });

  it("rejects OpenRouter candidates with unknown training or unauthorized retention", async () => {
    const factory = vi.fn<ModelFactory>(async () => fakeModel());
    const warn = vi.fn();
    const model = guardedModel(
      [
        { provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
        { provider: "openrouter", model: "recursive/flint-v1.1:free" },
        { provider: "openrouter", model: "owner/unreviewed:free" },
        { provider: "ollama" },
      ],
      ledger,
      factory,
      warn,
    );
    await model.getResponse(request);
    expect(factory).toHaveBeenCalledExactlyOnceWith({ provider: "ollama" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("training on request data is unknown"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("retention policy is unknown or unauthorized"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("has no reviewed OpenRouter privacy policy"),
    );
  });

  it("rechecks OpenRouter restrictions immediately before invocation", async () => {
    const policy = candidateCatalogue.candidates.find((candidate) => candidate.id === gemma)!;
    const original = { ...policy };
    const prohibited = fakeModel();
    const fallback = fakeModel();
    const factory = vi.fn<ModelFactory>(async (route) => {
      if (route.provider === "openrouter") {
        policy.blocked = true;
        return prohibited;
      }
      return fallback;
    });
    try {
      await guardedModel(
        [{ provider: "openrouter", model: gemma }, { provider: "ollama" }],
        ledger,
        factory,
        vi.fn(),
      ).getResponse(request);
      expect(prohibited.getResponse).not.toHaveBeenCalled();
      expect(fallback.getResponse).toHaveBeenCalledOnce();
    } finally {
      delete policy.blocked;
      Object.assign(policy, original);
    }
  });

  it("serializes authorized Gemma Safety Retention restrictions into the real request body", async () => {
    const captured = mockTransport();
    await withTrace("openrouter-transport", () =>
      guardedModel(
        [{ provider: "openrouter", model: gemma }],
        ledger,
        undefined,
        vi.fn(),
      ).getResponse(request),
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(captured[0]!.body.provider).toEqual({
      data_collection: "deny",
      only: ["google-ai-studio"],
      max_price: { prompt: 0, completion: 0 },
    });
  });

  it("serializes ZDR restrictions for other eligible OpenRouter models into the real request body", async () => {
    const candidate = zdrCandidate();
    candidateCatalogue.candidates.push(candidate);
    vi.stubEnv("LLM_INPUT_USD_PER_MILLION", "0");
    vi.stubEnv("LLM_OUTPUT_USD_PER_MILLION", "0");
    try {
      const captured = mockTransport();
      await withTrace("openrouter-transport", () =>
        guardedModel(
          [{ provider: "openrouter", model: candidate.id }],
          ledger,
          undefined,
          vi.fn(),
        ).getResponse(request),
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]!.body.provider).toEqual({
        zdr: true,
        data_collection: "deny",
        max_price: { prompt: 0, completion: 0 },
      });
    } finally {
      candidateCatalogue.candidates.pop();
    }
  });

  it("does not let caller-supplied providerData override OpenRouter restrictions", async () => {
    const candidate = zdrCandidate();
    candidateCatalogue.candidates.push(candidate);
    vi.stubEnv("LLM_INPUT_USD_PER_MILLION", "0");
    vi.stubEnv("LLM_OUTPUT_USD_PER_MILLION", "0");
    try {
      const captured = mockTransport();
      await withTrace("openrouter-transport", () =>
        guardedModel(
          [{ provider: "openrouter", model: candidate.id }],
          ledger,
          undefined,
          vi.fn(),
        ).getResponse({
          ...request,
          modelSettings: {
            providerData: {
              provider: {
                zdr: false,
                data_collection: "allow",
                only: ["untrusted-provider"],
                max_price: { prompt: 99, completion: 99 },
              },
            },
          },
        }),
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]!.body.provider).toEqual({
        zdr: true,
        data_collection: "deny",
        max_price: { prompt: 0, completion: 0 },
      });
    } finally {
      candidateCatalogue.candidates.pop();
    }
  });
});
