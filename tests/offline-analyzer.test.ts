import { describe, expect, it } from "vitest";
import { analysisResultSchema } from "../shared/analysis-schema";
import { analyzeOffline } from "../shared/offline-analyzer";

const falseExample =
  "Юрий Гагарин впервые полетел в космос 12 апреля 1963 года. Его полёт длился 5 часов. Роман «Война и мир» написал Фёдор Достоевский. Согласно статье 43 Конституции России, высшее образование обязательно для каждого гражданина.";

function analyzeValidOffline(text: string) {
  return analysisResultSchema.parse(analyzeOffline(text));
}

describe("offline fact checker", () => {
  it("finds contradictions backed by schema-valid local evidence", () => {
    const result = analyzeValidOffline(falseExample);
    expect(result.mode).toEqual({ retrieval: "offline", explanation: "local" });
    expect(result.statistics.contradicted).toBe(4);
    expect(result.score).toBeLessThan(45);

    const evidence = result.claims.flatMap((claim) => claim.evidence);
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.every((item) =>
      item.origin === "local"
      && item.offline
      && !item.snippetOnly
      && item.canonicalUrl === item.url
      && item.independenceGroup.length > 0
    )).toBe(true);
  });

  it("confirms known facts", () => {
    const result = analyzeValidOffline(
      "Юрий Гагарин впервые полетел в космос 12 апреля 1961 года. Полёт продолжался 108 минут.",
    );
    expect(result.statistics.verified).toBe(2);
    expect(result.verdict).toBe("trusted");
  });

  it("does not call an absent fact false", () => {
    const result = analyzeValidOffline(
      "В 2024 году школьная команда построила экспериментальный спутник.",
    );
    expect(result.claims[0]?.status).toBe("unverified");
    expect(result.claims[0]?.explanation).toContain("не доказывает");
  });
});
