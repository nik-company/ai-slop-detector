import { z } from "zod";

export const claimStatusSchema = z.enum([
  "verified",
  "contradicted",
  "unverified",
  "opinion",
]);

export const evidenceStanceSchema = z.enum(["supports", "contradicts", "context"]);
export const sourceQualitySchema = z.enum(["high", "medium", "low", "unknown"]);
export const sourceTypeSchema = z.enum([
  "primary",
  "official",
  "academic",
  "reference",
  "news",
  "organization",
  "other",
]);

export const evidenceSchema = z.object({
  sourceId: z.string(),
  title: z.string(),
  publisher: z.string(),
  excerpt: z.string(),
  url: z.string().url().optional(),
  canonicalUrl: z.string().url().optional(),
  domain: z.string().optional(),
  publishedAt: z.string().optional(),
  retrievedAt: z.string().optional(),
  origin: z.enum(["local", "web"]),
  stance: evidenceStanceSchema,
  relevance: z.number().min(0).max(1),
  snippetOnly: z.boolean(),
  sourceType: sourceTypeSchema,
  quality: z.object({
    level: sourceQualitySchema,
    score: z.number().min(0).max(1),
    reasons: z.array(z.string()),
  }),
  independenceGroup: z.string(),
  offline: z.boolean(),
});

export const sourceAssessmentSchema = z.object({
  sourceCount: z.number().int().nonnegative(),
  independentSourceCount: z.number().int().nonnegative(),
  supportingStrength: z.number().min(0).max(1),
  contradictingStrength: z.number().min(0).max(1),
  quality: sourceQualitySchema,
});

export const entitySchema = z.object({
  text: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  kind: z.enum(["date", "number", "name", "quote"]),
});

export const claimSchema = z.object({
  id: z.string(),
  text: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  status: claimStatusSchema,
  confidence: z.number().min(0).max(1),
  explanation: z.string(),
  evidence: z.array(evidenceSchema),
  sourceAssessment: sourceAssessmentSchema,
  entities: z.array(entitySchema),
});

export const fallbackSchema = z.object({
  from: z.literal("web"),
  to: z.literal("offline"),
  reason: z.enum(["not_configured", "network", "timeout", "provider_error", "no_results"]),
  message: z.string(),
});

export const analysisResultSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  mode: z.object({
    retrieval: z.enum(["offline", "web", "hybrid"]),
    explanation: z.enum(["local", "ai"]),
  }),
  fallback: fallbackSchema.optional(),
  score: z.number().int().min(0).max(100),
  verdict: z.enum(["trusted", "review", "risky"]),
  summary: z.string(),
  claims: z.array(claimSchema),
  statistics: z.object({
    characters: z.number().int().nonnegative(),
    claims: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    contradicted: z.number().int().nonnegative(),
    unverified: z.number().int().nonnegative(),
    webSources: z.number().int().nonnegative(),
    independentWebSources: z.number().int().nonnegative(),
  }),
  warnings: z.array(z.string()),
});

export const analyzeRequestSchema = z.object({
  text: z.string().trim().min(20).max(20_000),
  retrievalMode: z.enum(["auto", "web", "offline"]).optional().default("auto"),
  enhanceExplanation: z.boolean().optional().default(true),
});

export type ClaimStatus = z.infer<typeof claimStatusSchema>;
export type EvidenceStance = z.infer<typeof evidenceStanceSchema>;
export type SourceQuality = z.infer<typeof sourceQualitySchema>;
export type SourceType = z.infer<typeof sourceTypeSchema>;
export type Evidence = z.infer<typeof evidenceSchema>;
export type SourceAssessment = z.infer<typeof sourceAssessmentSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type AnalysisResult = z.infer<typeof analysisResultSchema>;
export type AnalyzeRequest = z.infer<typeof analyzeRequestSchema>;
