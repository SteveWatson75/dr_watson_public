import { describe, expect, it } from "vitest";
import { evaluationFixtures } from "./evaluation-fixtures.js";
import {
  candidateCatalogue,
  candidateCatalogueSchema,
  describeEvaluationError,
  eligibility,
  evaluationDiscoverySchema,
  rankCandidates,
  resultSchema,
  scoreResult,
  summarize,
  weights,
  type Candidate,
  type EvaluationResult,
} from "./model-evaluation.js";
import { normalizeGoModels } from "../providers/opencode-models.js";
import { modelCatalogue, modelCatalogueSchema } from "../providers/model-catalogue.js";
import { modelRoutes } from "../routing/provider-chain.js";
import { findCandidate, productionPrivacyEligibility } from "../providers/model-policy.js";

// Use the catalogue's checkedAt for age-related tests; use fixed dates for expiry tests.
const catalogueCheckedAt = new Date(candidateCatalogue.checkedAt);
// DeepSeek privacyValidThrough is 2026-11-30. Catalogue checkedAt is 2026-12-05.
// Use dates after catalogue checkedAt to avoid future-dated evidence rejection.
const deepSeekExpiry = new Date("2026-12-05T12:00:00Z"); // After catalogue checkedAt, but DeepSeek already expired
const deepSeekExpired = new Date("2026-12-06T00:00:00Z");
const candidate = candidateCatalogue.candidates.find((c) => c.provider === "opencode")!;
const fixture = evaluationFixtures.find((f) => f.id === "structured-json")!;
const tool = evaluationFixtures.find((f) => f.id === "standard-tool")!;
const result: EvaluationResult = {
  model: candidate.id,
  fixture: fixture.id,
  repetition: 0,
  latencyMs: 1000,
  inputTokens: 100,
  outputTokens: 50,
  content: JSON.stringify(fixture.expected),
  toolCalls: [],
  finishReason: "stop",
};
const discovery = {
  object: "list" as const,
  data: [
    {
      id: candidate.id,
      object: "model",
      created: 0,
      owned_by: "opencode",
      capabilities: { tools: { supported: true } },
    },
  ],
};
const models = normalizeGoModels(discovery);

describe("evaluation eligibility and catalogues", () => {
  it("requires privacy evidence, presence and tool support", () => {
    expect(eligibility(candidate, models, catalogueCheckedAt)).toEqual([]);
    expect(eligibility(candidate, [], catalogueCheckedAt)).toContain(
      "absent from current Go catalogue",
    );
    expect(eligibility(candidate, [{ ...models[0]!, raw: {} }], catalogueCheckedAt)).toContain(
      "tool support unverified",
    );
    expect(
      eligibility({ ...candidate, training: "unknown" }, models, catalogueCheckedAt),
    ).toContain("training prohibited or unknown");
    expect(
      eligibility({ ...candidate, retentionDays: null }, models, catalogueCheckedAt),
    ).toContain("unknown retention");
  });
  it("excludes every training-required candidate, even if available", () => {
    for (const c of candidateCatalogue.candidates.filter(
      (c) => c.training === "yes" && c.provider === "opencode",
    )) {
      expect(eligibility(c, [{ ...models[0]!, id: c.id }], catalogueCheckedAt)).toContain(
        "training prohibited or unknown",
      );
    }
  });
  it("never implicitly approves region restrictions and expires policy evidence", () => {
    expect(eligibility({ ...candidate, blocked: true }, models, catalogueCheckedAt)).toContain(
      candidate.restrictions,
    );
    expect(
      eligibility(
        candidate,
        models,
        new Date(Date.parse(candidateCatalogue.checkedAt) + 31 * 86400_000),
      ),
    ).toContain("privacy evidence needs refresh");
  });
  it("honors owner-approved Global access for DeepSeek without extending its ZDR agreement", () => {
    for (const id of ["deepseek-v4.1-flash", "deepseek-v4-pro"]) {
      const c = candidateCatalogue.candidates.find((c) => c.id === id)!;
      const available = [{ ...models[0]!, id }];
      // At catalogue checkedAt (2026-12-05), DeepSeek's ZDR agreement (valid through 2026-11-30) is already expired.
      expect(eligibility(c, available, deepSeekExpiry)).toContain("privacy agreement expired");
      expect(eligibility(c, available, deepSeekExpired)).toContain("privacy agreement expired");
      expect(eligibility(c, [], catalogueCheckedAt)).toContain("absent from current Go catalogue");
    }
    const beam = candidateCatalogue.candidates.find((c) => c.id === "beam-free")!;
    expect(beam.retentionDays).toBe(30);
    expect(beam.training).toBe("not-used");
    expect(beam.restrictions).toContain("Global settings do not waive model-specific exclusions");
  });
  it("rejects malformed, duplicate, unversioned or negative-price candidate catalogues", () => {
    for (const bad of [
      { ...candidateCatalogue, version: 2 },
      { ...candidateCatalogue, candidates: [candidate, candidate] },
      { ...candidateCatalogue, candidates: [{ ...candidate, output: -1 }] },
      { ...candidateCatalogue, candidates: [{ ...candidate, training: undefined }] },
      { ...candidateCatalogue, candidates: [{ ...candidate, privacyValidThrough: "not-a-date" }] },
    ])
      expect(candidateCatalogueSchema.safeParse(bad).success).toBe(false);
  });

  it("enforces privacy eligibility for OpenRouter candidates", () => {
    // OpenRouter candidate with training=unknown should be excluded
    const openrouterCandidate = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.training === "unknown",
    )!;
    expect(eligibility(openrouterCandidate, models, catalogueCheckedAt)).toContain(
      "training prohibited or unknown",
    );

    // OpenRouter candidate with retentionDays=null should be excluded
    const openrouterNoRetention = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.retentionDays === null,
    )!;
    expect(eligibility(openrouterNoRetention, models, catalogueCheckedAt)).toContain(
      "unknown retention",
    );

    // OpenRouter candidate with blocked=true should be excluded
    const openrouterBlocked = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.blocked === true,
    );
    if (openrouterBlocked) {
      expect(eligibility(openrouterBlocked, models, catalogueCheckedAt)).toContain(
        openrouterBlocked.restrictions,
      );
    }

    // OpenRouter candidate with privacyValidThrough expired should be excluded
    const openrouterWithExpiry = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.privacyValidThrough,
    );
    if (openrouterWithExpiry && openrouterWithExpiry.privacyValidThrough) {
      const expiredDate = new Date(
        Date.parse(openrouterWithExpiry.privacyValidThrough) + 86400_000,
      );
      // Ensure test date is after catalogue checkedAt to avoid future-dated catalogue check
      const testDate = new Date(
        Math.max(expiredDate.getTime(), catalogueCheckedAt.getTime() + 86400_000),
      );
      expect(eligibility(openrouterWithExpiry, models, testDate)).toContain(
        "privacy agreement expired",
      );
    }

    // Future-dated catalogue checkedAt should be rejected (now before checkedAt)
    const pastDate = new Date(Date.parse(candidateCatalogue.checkedAt) - 86400_000);
    expect(eligibility(openrouterCandidate, models, pastDate)).toContain(
      "privacy evidence needs refresh",
    );
  });

  it("enforces provider-specific policy lookup: OpenCode approval does not authorize OpenRouter", () => {
    // A model ID that exists in both providers (hypothetically) must be checked per provider
    const opencodeCandidate = candidateCatalogue.candidates.find(
      (c) => c.provider === "opencode" && c.training === "not-used" && c.retentionDays === 0,
    )!;
    const openrouterCandidate = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.training === "unknown",
    )!;

    // OpenCode candidate is eligible
    expect(eligibility(opencodeCandidate, models, catalogueCheckedAt)).toEqual([]);

    // OpenRouter candidate with same/similar ID but different provider is not eligible due to training=unknown
    expect(eligibility(openrouterCandidate, models, catalogueCheckedAt)).toContain(
      "training prohibited or unknown",
    );
  });

  it("enforces provider-specific policy lookup for identical model IDs", () => {
    const sharedId = "shared/model-id";
    const now = new Date("2026-12-05T12:00:00Z");
    const opencodeCandidate: Candidate = {
      id: sharedId,
      provider: "opencode",
      tiers: ["cheap"],
      training: "not-used",
      retentionDays: 0,
      restrictions: "OpenCode reviewed policy",
      evidenceCheckedAt: "2026-11-16",
      input: 0,
      output: 0,
    };
    const openrouterCandidate: Candidate = {
      id: sharedId,
      provider: "openrouter",
      tiers: ["cheap"],
      training: "not-used",
      retentionDays: null,
      restrictions: "OpenRouter retention unknown",
      evidenceCheckedAt: "2026-12-05",
      input: 0,
      output: 0,
    };
    candidateCatalogue.candidates.push(opencodeCandidate, openrouterCandidate);
    try {
      // findCandidate disambiguates identical model IDs by provider.
      expect(findCandidate("opencode", sharedId)).toBe(opencodeCandidate);
      expect(findCandidate("openrouter", sharedId)).toBe(openrouterCandidate);

      // Eligibility follows candidate.provider: OpenCode needs Go catalogue
      // presence, OpenRouter does not and applies its own retention policy.
      expect(eligibility(opencodeCandidate, [], now)).toContain("absent from current Go catalogue");
      expect(eligibility(openrouterCandidate, [], now)).not.toContain(
        "absent from current Go catalogue",
      );
      expect(eligibility(openrouterCandidate, [], now)).toContain("unknown retention");
      expect(eligibility(opencodeCandidate, [{ ...models[0]!, id: sharedId }], now)).toEqual([]);

      // Production policy lookup uses the requested provider, never a global ID
      // match, so an OpenCode approval cannot authorize the OpenRouter entry.
      expect(productionPrivacyEligibility("opencode", sharedId, now).eligible).toBe(true);
      expect(productionPrivacyEligibility("openrouter", sharedId, now)).toMatchObject({
        eligible: false,
        reviewed: true,
        reason: "retention policy is unknown or unauthorized",
      });
    } finally {
      candidateCatalogue.candidates.splice(-2);
    }
  });

  it("productionPrivacyEligibility requires provider and rejects cross-provider authorization", () => {
    // OpenCode mimo-v2.6-pro is reviewed and eligible
    expect(productionPrivacyEligibility("opencode", "mimo-v2.6-pro")).toEqual({
      eligible: true,
      reviewed: true,
    });

    // OpenRouter has no reviewed policy for this ID, so it fails closed rather
    // than inheriting the OpenCode approval.
    expect(productionPrivacyEligibility("openrouter", "mimo-v2.6-pro")).toEqual({
      eligible: false,
      reviewed: false,
      reason: "has no reviewed OpenRouter privacy policy",
    });

    // DeepSeek on OpenCode: expired privacy approval
    expect(
      productionPrivacyEligibility("opencode", "deepseek-v4-pro", new Date("2026-12-01")),
    ).toEqual({
      eligible: false,
      reviewed: true,
      reason: "privacy approval expired after 2026-11-30",
    });

    // DeepSeek on OpenRouter (no such entry): unreviewed and blocked.
    expect(productionPrivacyEligibility("openrouter", "deepseek-v4-pro")).toEqual({
      eligible: false,
      reviewed: false,
      reason: "has no reviewed OpenRouter privacy policy",
    });
  });

  it("narrows Safety Retention exception to authorized Google Gemma models only", () => {
    // Authorized Gemma models: Safety Retention allowed (training=not-used, valid privacyValidThrough)
    const gemma26b = candidateCatalogue.candidates.find(
      (c) => c.id === "google/gemma-4-26b-a4b-it:free",
    )!;
    const gemma31b = candidateCatalogue.candidates.find(
      (c) => c.id === "google/gemma-4-31b-it:free",
    )!;
    expect(gemma26b.training).toBe("not-used");
    expect(gemma26b.retentionDays).toBeNull();
    expect(gemma26b.privacyValidThrough).toBe("2026-12-05");
    expect(eligibility(gemma26b, models, catalogueCheckedAt)).not.toContain("unknown retention");
    expect(eligibility(gemma31b, models, catalogueCheckedAt)).not.toContain("unknown retention");

    // Unauthorized OpenRouter model with retentionDays=null and privacyValidThrough: should be rejected
    const unauthorizedWithExpiry = {
      ...gemma26b,
      id: "unauthorized/model:free",
      provider: "openrouter" as const,
    };
    expect(eligibility(unauthorizedWithExpiry, models, catalogueCheckedAt)).toContain(
      "unknown retention",
    );

    // Unauthorized OpenRouter model with training=unknown: should be rejected
    const unauthorizedTraining = {
      ...gemma26b,
      id: "unauthorized/model2:free",
      provider: "openrouter" as const,
      training: "unknown" as const,
    };
    expect(eligibility(unauthorizedTraining, models, catalogueCheckedAt)).toContain(
      "training prohibited or unknown",
    );

    // Other OpenRouter candidates with retentionDays=null remain excluded
    const flint = candidateCatalogue.candidates.find((c) => c.id === "recursive/flint-v1.1:free")!;
    expect(flint.retentionDays).toBeNull();
    expect(flint.training).toBe("not-used");
    expect(flint.privacyValidThrough).toBeUndefined();
    expect(eligibility(flint, models, catalogueCheckedAt)).toContain("unknown retention");
  });

  it("enforces independent evidence freshness per candidate (A5)", () => {
    const opencodeCandidate = candidateCatalogue.candidates.find(
      (c) => c.provider === "opencode" && c.id === "mimo-v2.6-pro",
    )!;
    const openrouterCandidate = candidateCatalogue.candidates.find(
      (c) => c.provider === "openrouter" && c.id === "google/gemma-4-26b-a4b-it:free",
    )!;

    // OpenCode evidence keeps its historical 2026-11-16 date; OpenRouter was
    // independently verified on 2026-12-05.
    expect(opencodeCandidate.evidenceCheckedAt).toBe("2026-11-16");
    expect(openrouterCandidate.evidenceCheckedAt).toBe("2026-12-05");

    // Simulate updating OpenRouter evidence to a later date (e.g., 2027-01-05)
    // while OpenCode evidence remains at 2026-11-16
    const updatedOpenRouterCandidate = { ...openrouterCandidate, evidenceCheckedAt: "2027-01-05" };
    const futureDate = new Date("2027-01-10"); // 5 days after OpenRouter update, 55 days after OpenCode

    // OpenRouter candidate with updated evidence: fresh (5 days old)
    expect(eligibility(updatedOpenRouterCandidate, models, futureDate)).not.toContain(
      "privacy evidence needs refresh",
    );

    // OpenCode candidate with old evidence: stale (55 days old, >30 days)
    expect(eligibility(opencodeCandidate, models, futureDate)).toContain(
      "privacy evidence needs refresh",
    );

    // Future-dated evidence should be rejected for both
    const futureEvidenceCandidate = { ...opencodeCandidate, evidenceCheckedAt: "2027-02-01" };
    expect(eligibility(futureEvidenceCandidate, models, new Date("2027-01-15"))).toContain(
      "privacy evidence needs refresh",
    );
  });

  it("falls back to catalogue checkedAt when evidenceCheckedAt is missing", () => {
    // Create a candidate without evidenceCheckedAt (backward compatibility)
    const candidateWithoutEvidenceDate = {
      ...candidateCatalogue.candidates.find((c) => c.id === "mimo-v2.6-pro")!,
      evidenceCheckedAt: undefined,
    };
    // Should use catalogue checkedAt (2026-12-05) for freshness check
    const futureDate = new Date("2026-12-15");
    expect(eligibility(candidateWithoutEvidenceDate, models, futureDate)).not.toContain(
      "privacy evidence needs refresh",
    );

    const staleDate = new Date("2027-01-10");
    expect(eligibility(candidateWithoutEvidenceDate, models, staleDate)).toContain(
      "privacy evidence needs refresh",
    );
  });
  it("rejects malformed or duplicate discovery instead of normalizing invalid identities", () => {
    expect(evaluationDiscoverySchema.safeParse(discovery).success).toBe(true);
    for (const bad of [
      {},
      { object: "list", data: [] },
      { ...discovery, data: [{ id: null }] },
      { ...discovery, data: [discovery.data[0], discovery.data[0]] },
    ]) {
      expect(evaluationDiscoverySchema.safeParse(bad).success).toBe(false);
    }
  });
  it("preserves validated production fallback order and final local route for all tiers", () => {
    expect(modelCatalogueSchema.safeParse(modelCatalogue).success).toBe(true);
    for (const tier of ["cheap", "standard", "hard"] as const) {
      expect(modelRoutes(tier, "auto")).toEqual([
        ...modelCatalogue.tierRoutes[tier],
        modelCatalogue.localFallback,
      ]);
    }
  });
});

describe("deterministic scoring", () => {
  it("keeps a bounded, unique fixture suite with tool evidence in every tier", () => {
    expect(evaluationFixtures.length).toBeGreaterThanOrEqual(12);
    expect(evaluationFixtures.length).toBeLessThanOrEqual(20);
    expect(new Set(evaluationFixtures.map((f) => f.id)).size).toBe(evaluationFixtures.length);
    for (const tier of ["cheap", "standard", "hard"]) {
      expect(evaluationFixtures.some((f) => f.tier === tier && f.tool)).toBe(true);
    }
  });
  it("uses the requested weights", () => {
    expect(weights).toEqual({
      correctness: 0.35,
      tool: 0.25,
      adherence: 0.2,
      latency: 0.1,
      efficiency: 0.1,
    });
  });
  it("scores exact structured answers, ignoring object key order", () => {
    expect(scoreResult(fixture, { ...result, content: '{"total":2,"ids":[4,9]}' })).toMatchObject({
      correctness: 1,
      adherence: 1,
      tool: null,
      review: false,
    });
    expect(scoreResult(fixture, { ...result, content: '{"total":2,"ids":[9,4]}' })).toMatchObject({
      correctness: 0.5,
      review: true,
    });
    expect(
      scoreResult(fixture, { ...result, content: '{"total":2,"ids":[4,9],"extra":true}' }),
    ).toMatchObject({ correctness: 1, adherence: 0, review: true });
  });
  it("gives missing, malformed, truncated and failed results no credit", () => {
    for (const bad of [
      undefined,
      {},
      { ...result, latencyMs: -1 },
      { ...result, content: "```json\n{}\n```" },
      { ...result, finishReason: "length" },
      { ...result, error: "HTTP 429" },
    ]) {
      expect(scoreResult(fixture, bad)).toMatchObject({
        correctness: 0,
        adherence: 0,
        review: true,
      });
    }
    expect(resultSchema.safeParse({ ...result, outputTokens: NaN }).success).toBe(false);
  });
  it("requires one named tool, exact arguments, no extra text or extra arguments", () => {
    const good = {
      ...result,
      fixture: tool.id,
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{ name: "record_result", arguments: JSON.stringify(tool.expected) }],
    };
    expect(scoreResult(tool, good)).toMatchObject({ correctness: 1, adherence: 1, tool: 1 });
    for (const bad of [
      { ...good, toolCalls: [...good.toolCalls, ...good.toolCalls] },
      { ...good, content: "done" },
      { ...good, toolCalls: [{ name: "wrong", arguments: JSON.stringify(tool.expected) }] },
      {
        ...good,
        toolCalls: [{ name: "record_result", arguments: '{"issue":7,"priority":"P1","extra":1}' }],
      },
    ])
      expect(scoreResult(tool, bad)).toMatchObject({ tool: 0, adherence: 0, review: true });
  });
  it("does not treat JSON containing a tool name as an actual call", () => {
    expect(scoreResult(tool, { ...result, content: JSON.stringify(tool.expected) })).toMatchObject({
      tool: 0,
    });
  });
  it("allows only conservative whitespace/semicolon code normalization", () => {
    const code = evaluationFixtures.find((f) => f.id === "bounded-refactor")!;
    expect(scoreResult(code, { ...result, content: JSON.stringify(code.expected) })).toMatchObject({
      correctness: 1,
    });
    expect(
      scoreResult(code, {
        ...result,
        content: '{"code":"export function twice(n:number):number{return n*2}"}',
      }),
    ).toMatchObject({ correctness: 0, review: true });
  });
  it("counts missing and duplicate observations as zero, never silently drops failures", () => {
    const summary = summarize(candidate, [fixture], [result], 2);
    expect(summary.components.correctness).toBe(0.5);
    expect(summary.complete).toBe(false);
    expect(summary.review).toBe(true);
    expect(summarize(candidate, [fixture], [result, result], 2).components.correctness).toBe(0);
  });
  it("does not award tool credit where no tool test exists", () => {
    expect(summarize(candidate, [fixture], [result], 2).components.tool).toBe(0);
  });
  it("reports availability and reliability separately from accuracy", () => {
    const summary = summarize(candidate, [fixture], [result], 2);
    expect(summary.outcomes).toEqual({
      attempts: 2,
      responses: 1,
      usable: 1,
      errors: 0,
      timeouts: 0,
      missing: 1,
    });
    expect(summary.availability).toBe(0.5);
    expect(summary.reliability).toBe(0.5);
    const failed = summarize(
      candidate,
      [fixture],
      [{ ...result, error: "timeout", inputTokens: null, outputTokens: null }],
      1,
    );
    expect(failed.outcomes).toMatchObject({
      attempts: 1,
      responses: 0,
      usable: 0,
      errors: 1,
      timeouts: 1,
    });
    expect(failed.availability).toBe(0);
    expect(failed.components.correctness).toBe(0);
  });
  it("labels timeouts and HTTP failures without persisting error bodies", () => {
    expect(describeEvaluationError({ name: "APIConnectionTimeoutError" })).toBe("timeout");
    expect(describeEvaluationError({ status: 429 })).toBe("HTTP 429");
    expect(describeEvaluationError(new Error("secret response body"))).toBe("transport failure");
    expect(describeEvaluationError(undefined)).toBe("transport failure");
  });
  it("uses cost in fixed score bands, then score and exact ID as deterministic ties", () => {
    const rows = [
      { model: "b", score: 97, allowanceUsd: 2 },
      { model: "a", score: 96, allowanceUsd: 1 },
      { model: "c", score: 91, allowanceUsd: 0 },
    ];
    expect(rankCandidates(rows).map((r) => r.model)).toEqual(["a", "b", "c"]);
    const tied = ["z", "a"].map((model) => ({ model, score: 95, allowanceUsd: 0 }));
    expect(rankCandidates(tied).map((r) => r.model)).toEqual(["a", "z"]);
    expect(rankCandidates(tied.reverse()).map((r) => r.model)).toEqual(["a", "z"]);
  });
});
