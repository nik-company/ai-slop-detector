import type { Claim, ClaimStatus, Evidence, SourceAssessment, SourceQuality } from "./analysis-schema";

const qualityRank: Record<SourceQuality, number> = {
  high: 3,
  medium: 2,
  low: 1,
  unknown: 0,
};

export const emptySourceAssessment: SourceAssessment = {
  sourceCount: 0,
  independentSourceCount: 0,
  supportingStrength: 0,
  contradictingStrength: 0,
  quality: "unknown",
};

export function evidenceStrength(evidence: Evidence): number {
  const extractionFactor = evidence.snippetOnly ? 0.62 : 1;
  const relevanceFactor = 0.35 + evidence.relevance * 0.65;
  return Math.min(1, evidence.quality.score * extractionFactor * relevanceFactor);
}

function combineIndependentStrength(values: number[]): number {
  const ordered = [...values].sort((a, b) => b - a);
  let remaining = 1;
  ordered.forEach((value, index) => {
    const diminishing = value * Math.max(0.45, 1 - index * 0.18);
    remaining *= 1 - diminishing;
  });
  return Math.min(1, 1 - remaining);
}

export function assessEvidence(evidence: Evidence[]): SourceAssessment {
  if (!evidence.length) return { ...emptySourceAssessment };

  const byGroup = new Map<string, { supports: number; contradicts: number }>();
  for (const item of evidence) {
    const current = byGroup.get(item.independenceGroup) ?? { supports: 0, contradicts: 0 };
    const strength = evidenceStrength(item);
    if (item.stance === "supports") current.supports = Math.max(current.supports, strength);
    if (item.stance === "contradicts") current.contradicts = Math.max(current.contradicts, strength);
    byGroup.set(item.independenceGroup, current);
  }

  const bestQuality = evidence.reduce<SourceQuality>(
    (best, item) => qualityRank[item.quality.level] > qualityRank[best] ? item.quality.level : best,
    "unknown",
  );

  return {
    sourceCount: evidence.length,
    independentSourceCount: byGroup.size,
    supportingStrength: combineIndependentStrength([...byGroup.values()].map((item) => item.supports).filter(Boolean)),
    contradictingStrength: combineIndependentStrength([...byGroup.values()].map((item) => item.contradicts).filter(Boolean)),
    quality: bestQuality,
  };
}

export function classifyAssessment(assessment: SourceAssessment): {
  status: Exclude<ClaimStatus, "opinion">;
  confidence: number;
} {
  const { supportingStrength, contradictingStrength } = assessment;
  const strongest = Math.max(supportingStrength, contradictingStrength);
  const margin = Math.abs(supportingStrength - contradictingStrength);

  if (supportingStrength >= 0.55 && supportingStrength > contradictingStrength + 0.15) {
    return { status: "verified", confidence: Math.min(0.99, strongest * 0.78 + margin * 0.22) };
  }
  if (contradictingStrength >= 0.55 && contradictingStrength > supportingStrength + 0.15) {
    return { status: "contradicted", confidence: Math.min(0.99, strongest * 0.78 + margin * 0.22) };
  }
  return { status: "unverified", confidence: strongest ? Math.max(0.25, strongest * 0.7) : 0.25 };
}

export function calculateResultScore(claims: Claim[]): number {
  const factual = claims.filter((claim) => claim.status !== "opinion");
  if (!factual.length) return 50;

  const score = factual.reduce((sum, claim) => {
    const { supportingStrength, contradictingStrength } = claim.sourceAssessment;
    return sum + 50 + 50 * (supportingStrength - contradictingStrength);
  }, 0) / factual.length;

  return Math.max(0, Math.min(100, Math.round(score)));
}

export function verdictForScore(score: number): "trusted" | "review" | "risky" {
  return score >= 76 ? "trusted" : score >= 45 ? "review" : "risky";
}
