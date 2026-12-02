import { describe, expect, it } from "vitest";
import {
  analysisResultSchema,
  evidenceSchema,
  type Claim,
  type Evidence,
  type SourceAssessment,
} from "../shared/analysis-schema";
import {
  assessEvidence,
  calculateResultScore,
  classifyAssessment,
  evidenceStrength,
} from "../shared/scoring";

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return evidenceSchema.parse({
    sourceId: "source-1",
    title: "Источник",
    publisher: "example.org",
    excerpt: "Полный текст подтверждающего фрагмента.",
    url: "https://example.org/article",
    canonicalUrl: "https://example.org/article",
    domain: "example.org",
    origin: "web",
    stance: "supports",
    relevance: 1,
    snippetOnly: false,
    sourceType: "official",
    quality: { level: "high", score: 0.8, reasons: ["fixture"] },
    independenceGroup: "example.org",
    offline: false,
    ...overrides,
  });
}

function assessment(overrides: Partial<SourceAssessment> = {}): SourceAssessment {
  return {
    sourceCount: 1,
    independentSourceCount: 1,
    supportingStrength: 0,
    contradictingStrength: 0,
    quality: "high",
    ...overrides,
  };
}

function schemaValidClaims(items: Array<Partial<Claim> & Pick<Claim, "id" | "status" | "sourceAssessment">>): Claim[] {
  return analysisResultSchema.parse({
    id: "scoring-fixture",
    createdAt: "2026-01-01T00:00:00.000Z",
    mode: { retrieval: "web", explanation: "local" },
    score: 50,
    verdict: "review",
    summary: "Fixture",
    claims: items.map((item, index) => ({
      text: `Утверждение ${index + 1}`,
      start: index * 20,
      end: index * 20 + 15,
      confidence: 0.8,
      explanation: "Fixture",
      evidence: [],
      entities: [],
      ...item,
    })),
    statistics: {
      characters: 100,
      claims: items.length,
      verified: items.filter((item) => item.status === "verified").length,
      contradicted: items.filter((item) => item.status === "contradicted").length,
      unverified: items.filter((item) => item.status === "unverified").length,
      webSources: 0,
      independentWebSources: 0,
    },
    warnings: [],
  }).claims;
}

describe("evidence scoring", () => {
  it("combines independent groups", () => {
    const first = evidence({ sourceId: "a", independenceGroup: "a.example" });
    const second = evidence({
      sourceId: "b",
      url: "https://b.example/article",
      canonicalUrl: "https://b.example/article",
      domain: "b.example",
      independenceGroup: "b.example",
    });

    const result = assessEvidence([first, second]);
    expect(result.independentSourceCount).toBe(2);
    expect(result.supportingStrength).toBeGreaterThan(evidenceStrength(first));
  });

  it("does not amplify duplicate sources from one independence group", () => {
    const stronger = evidence({ sourceId: "a", independenceGroup: "publisher.example" });
    const duplicate = evidence({
      sourceId: "b",
      url: "https://news.publisher.example/duplicate",
      canonicalUrl: "https://news.publisher.example/duplicate",
      domain: "news.publisher.example",
      independenceGroup: "publisher.example",
      quality: { level: "medium", score: 0.6, reasons: ["fixture"] },
    });

    const result = assessEvidence([stronger, duplicate]);
    expect(result.sourceCount).toBe(2);
    expect(result.independentSourceCount).toBe(1);
    expect(result.supportingStrength).toBeCloseTo(evidenceStrength(stronger));
  });

  it.each([
    ["supports", assessment({ supportingStrength: 0.8 }), "verified"],
    ["contradicts", assessment({ contradictingStrength: 0.8 }), "contradicted"],
    ["conflicting evidence", assessment({ supportingStrength: 0.8, contradictingStrength: 0.75 }), "unverified"],
    ["no evidence", assessment({ sourceCount: 0, independentSourceCount: 0, quality: "unknown" }), "unverified"],
  ] as const)("classifies %s", (_case, input, expected) => {
    expect(classifyAssessment(input).status).toBe(expected);
  });

  it("calculates score from support and contradiction while ignoring opinions", () => {
    const claims = schemaValidClaims([
      { id: "supported", status: "verified", sourceAssessment: assessment({ supportingStrength: 0.8 }) },
      { id: "contradicted", status: "contradicted", sourceAssessment: assessment({ contradictingStrength: 0.4 }) },
      { id: "opinion", status: "opinion", sourceAssessment: assessment({ supportingStrength: 1 }) },
    ]);

    expect(calculateResultScore(claims)).toBe(60);
    expect(calculateResultScore(schemaValidClaims([
      { id: "only-opinion", status: "opinion", sourceAssessment: assessment() },
    ]))).toBe(50);
  });
});
