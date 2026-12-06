import { z } from "zod";
import candidatesJson from "../../config/evaluation-candidates.json" with { type: "json" };

// Shared reviewed metadata, not an automatic model-discovery approval.
export const candidateCatalogueSchema = z
  .object({
    version: z.literal(1),
    checkedAt: z.iso.date(),
    source: z.url(),
    candidates: z
      .array(
        z
          .object({
            id: z.string().min(1),
            provider: z.enum(["opencode", "openrouter"]).default("opencode"),
            tiers: z.array(z.enum(["cheap", "standard", "hard"])).min(1),
            training: z.enum(["not-used", "yes", "unknown"]),
            retentionDays: z.number().int().nonnegative().nullable(),
            restrictions: z.string().min(1),
            blocked: z.boolean().optional(),
            privacyValidThrough: z.iso.date().optional(),
            // Per-candidate evidence freshness date. Independent of catalogue checkedAt.
            // Updating one provider's evidence must not refresh another provider's evidence.
            evidenceCheckedAt: z.iso.date().optional(),
            input: z.number().finite().nonnegative(),
            output: z.number().finite().nonnegative(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .refine(
    (c) => new Set(c.candidates.map((m) => `${m.provider}:${m.id}`)).size === c.candidates.length,
    "duplicate candidate provider:id combination",
  );

export const candidateCatalogue = candidateCatalogueSchema.parse(candidatesJson);
export type Candidate = (typeof candidateCatalogue.candidates)[number];

export type ProviderModelKey = `${"opencode" | "openrouter"}:${string}`;

// An approval is valid through the entire named UTC day. No setting is enabled
// or approval renewed here. Unknown models have no dated approval in this table.
export function privacyApprovalExpired(
  policy: Pick<Candidate, "privacyValidThrough"> | undefined,
  now = new Date(),
): boolean {
  if (!policy?.privacyValidThrough) return false;
  return (
    !Number.isFinite(now.getTime()) ||
    now.getTime() >= Date.parse(policy.privacyValidThrough) + 86400_000
  );
}

// Find candidate by provider:model combination. Returns undefined if not found.
export function findCandidate(
  provider: "opencode" | "openrouter",
  model: string,
): Candidate | undefined {
  return candidateCatalogue.candidates.find(
    (candidate) => candidate.provider === provider && candidate.id === model,
  );
}

// Production preserves OpenCode manual models outside this reviewed table;
// callers must surface that unreviewed status, not present it as privacy
// approval. OpenRouter fails closed without reviewed evidence. Evaluation
// eligibility remains stricter and separately requires reviewed evidence.
export function productionPrivacyEligibility(
  provider: "opencode" | "openrouter",
  model: string,
  now = new Date(),
): {
  eligible: boolean;
  reviewed: boolean;
  reason?: string;
} {
  const policy = findCandidate(provider, model);
  if (!policy) {
    // OpenCode preserves the explicit manual-model path; it is allowed with a
    // warning because the model is not privacy-approved. OpenRouter candidates
    // fail closed: without reviewed training/retention evidence there is no
    // privacy policy to enforce.
    if (provider === "openrouter") {
      return {
        eligible: false,
        reviewed: false,
        reason: "has no reviewed OpenRouter privacy policy",
      };
    }
    return { eligible: true, reviewed: false };
  }
  if (policy.training === "yes")
    return { eligible: false, reviewed: true, reason: "requires training on request data" };
  if (policy.blocked)
    return {
      eligible: false,
      reviewed: true,
      reason: `privacy policy blocked: ${policy.restrictions}`,
    };
  if (privacyApprovalExpired(policy, now)) {
    return {
      eligible: false,
      reviewed: true,
      reason: `privacy approval expired after ${policy.privacyValidThrough}`,
    };
  }
  if (provider === "openrouter") {
    if (policy.training !== "not-used") {
      return {
        eligible: false,
        reviewed: true,
        reason: "training on request data is unknown",
      };
    }
    // The owner explicitly authorized Safety Retention for the verified Google
    // Gemma free endpoints. Every other OpenRouter candidate needs a known
    // retention policy (ZDR) to remain eligible.
    if (policy.retentionDays === null && !isAuthorizedGemmaModel(policy.id)) {
      return {
        eligible: false,
        reviewed: true,
        reason: "retention policy is unknown or unauthorized",
      };
    }
  }
  return { eligible: true, reviewed: true };
}

// Centralized OpenRouter provider preferences for privacy and pricing enforcement.
// Used by both production runtime (provider.ts) and evaluation runner (evaluate-models.ts).
// Returns the provider preferences object to be sent as the `provider` parameter
// in OpenRouter API requests.
export function openRouterProviderPreferences(model: string): Record<string, unknown> {
  const isAuthorizedGemma =
    model === "google/gemma-4-26b-a4b-it:free" || model === "google/gemma-4-31b-it:free";

  if (isAuthorizedGemma) {
    // Owner authorized 2026-12-05: Safety Retention acceptable for these verified Google endpoints
    // No ZDR requirement; restrict to Google AI Studio provider; deny training collection
    return {
      provider: {
        data_collection: "deny",
        only: ["google-ai-studio"],
        max_price: { prompt: 0, completion: 0 },
      },
    };
  }

  // Enforce ZDR for other OpenRouter routes (repository policy requires ZDR)
  // Deny providers that collect data for training; limit to free models only
  return {
    provider: {
      zdr: true,
      data_collection: "deny",
      max_price: { prompt: 0, completion: 0 },
    },
  };
}

// Check if a model is an owner-authorized Gemma free model with Safety Retention exception.
export function isAuthorizedGemmaModel(model: string): boolean {
  return model === "google/gemma-4-26b-a4b-it:free" || model === "google/gemma-4-31b-it:free";
}
