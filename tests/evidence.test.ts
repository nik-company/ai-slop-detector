import { describe, expect, it } from "vitest";
import { evidenceSchema } from "../shared/analysis-schema";
import { buildWebEvidence, deduplicateEvidence, inferDeterministicStance } from "../server/evidence";
import type { TavilyResult } from "../server/tavily-provider";

function result(overrides: Partial<TavilyResult> = {}): TavilyResult {
  return {
    title: "Источник",
    url: "https://news.example.com/article",
    content: "Короткий поисковый сниппет.",
    raw_content: null,
    score: 0.8,
    published_date: null,
    ...overrides,
  };
}

describe("web evidence", () => {
  it("deduplicates tracking URL variants", () => {
    const built = buildWebEvidence("claim-1", "проверяемое утверждение", [
      result({ url: "https://example.com/article?utm_source=one&gclid=abc#section" }),
      result({ url: "https://example.com/article?utm_medium=two&fbclid=def" }),
    ]);

    expect(built).toHaveLength(1);
    expect(built[0]?.canonicalUrl).toBe("https://example.com/article");
    expect(evidenceSchema.safeParse(built[0]).success).toBe(true);

    const duplicate = { ...built[0]!, sourceId: "duplicate", url: "https://tracker.invalid/redirect" };
    expect(deduplicateEvidence([built[0]!, duplicate])).toHaveLength(1);
  });

  it("groups subdomains by registrable domain and keeps other domains independent", () => {
    const built = buildWebEvidence("claim-1", "утверждение", [
      result({ url: "https://news.example.com/one" }),
      result({ url: "https://research.example.com/two" }),
      result({ url: "https://independent.org/three" }),
    ]);

    expect(built.map((item) => item.domain)).toEqual([
      "news.example.com",
      "research.example.com",
      "independent.org",
    ]);
    expect(built.map((item) => item.independenceGroup)).toEqual([
      "example.com",
      "example.com",
      "independent.org",
    ]);
    expect(new Set(built.map((item) => item.independenceGroup)).size).toBe(2);
  });

  it("rates full raw content above snippet-only evidence", () => {
    const [full, snippet] = buildWebEvidence("claim-1", "Юрий Гагарин полетел", [
      result({
        url: "https://example.com/full",
        raw_content: "Юрий Гагарин полетел в космос 12 апреля 1961 года.",
      }),
      result({
        url: "https://example.net/snippet",
        content: "Юрий Гагарин полетел в космос.",
        raw_content: null,
      }),
    ]);

    expect(full?.snippetOnly).toBe(false);
    expect(snippet?.snippetOnly).toBe(true);
    expect(full!.quality.score).toBeGreaterThan(snippet!.quality.score);
    expect(full?.quality.reasons).toContain("Получен текст страницы, а не только поисковый сниппет");
    expect(snippet?.quality.reasons).toContain("Доступен только поисковый сниппет");
  });

  it("extracts the excerpt around a real claim term from raw content", () => {
    const prefix = "Вводный текст без искомых слов. ".repeat(20);
    const marker = "Юрий Гагарин совершил первый орбитальный полёт 12 апреля 1961 года.";
    const suffix = " Последующий исторический обзор.".repeat(30);
    const [built] = buildWebEvidence("claim-1", "Гагарин совершил орбитальный полёт", [
      result({ raw_content: `${prefix}${marker}${suffix}` }),
    ]);

    expect(built?.excerpt).toContain(marker);
    expect(built?.excerpt).not.toBe("Короткий поисковый сниппет.");
    expect(built?.excerpt.length).toBeLessThanOrEqual(700);
    expect(evidenceSchema.safeParse(built).success).toBe(true);
  });

  it("treats institutional facts as contradiction of a non-existence claim", () => {
    const excerpt = "Финляндия является государством, членом ООН и имеет парламент и правительство.";
    expect(inferDeterministicStance("Финляндии не существует.", excerpt)).toBe("contradicts");

    const [built] = buildWebEvidence("claim-1", "Финляндии не существует.", [
      result({
        title: "Финляндия",
        url: "https://example.org/finland",
        raw_content: `Содержание 1 География 2 История. ${excerpt} Столица государства — Хельсинки.`,
        score: 0.95,
      }),
    ]);

    expect(built?.stance).toBe("contradicts");
    expect(built?.excerpt).toContain("членом ООН");
    expect(built?.excerpt).not.toContain("Содержание 1 География");
  });

  it("treats an explicit satire or conspiracy debunk as contradiction", () => {
    const excerpt = "Движение «Птицы ненастоящие» изначально является сатирой, а не настоящей теорией заговора.";
    expect(inferDeterministicStance("Настоящих птиц больше нет.", excerpt)).toBe("contradicts");

    const [built] = buildWebEvidence("claim-1", "Настоящих птиц больше нет.", [
      result({
        title: "Откуда взялась теория заговора",
        url: "https://example.org/birds-arent-real",
        raw_content: `Американское движение появилось в 2017 году. ${excerpt}`,
        score: 0.94,
      }),
    ]);
    expect(built?.stance).toBe("contradicts");
    expect(built?.excerpt).toContain("является сатирой");
  });

  it("supports a directly matching OpenAI and Hugging Face incident claim", () => {
    const claim = "ИИ от OpenAI взломали Hugging Face.";
    const excerpt = "OpenAI подтвердила, что её ИИ-агенты взломали инфраструктуру Hugging Face.";
    expect(inferDeterministicStance(claim, excerpt)).toBe("supports");

    const [built] = buildWebEvidence("claim-1", claim, [
      result({
        title: "The Hugging Face incident",
        url: "https://openai.com/index/hugging-face-incident",
        raw_content: excerpt,
        score: 0.98,
      }),
    ]);
    expect(built?.stance).toBe("supports");
    expect(built?.sourceType).toBe("primary");
    expect(built?.quality.level).toBe("high");

    const [titleOnly] = buildWebEvidence("claim-1", claim, [
      result({
        title: "OpenAI agents hacked Hugging Face infrastructure",
        url: "https://news.example/incident",
        raw_content: "Подробный технический отчёт об инциденте и его последствиях.",
        score: 0.9,
      }),
    ]);
    expect(titleOnly?.stance).toBe("supports");
  });

  it("separates the historical polywater claim from later contamination evidence", () => {
    const history = "В 1962 году советские ученые опубликовали сообщение об открытии аномальной полимеризованной воды.";
    const debunk = "Позже оказалось, что сенсация была связана с загрязнением обычной воды и примесями.";
    const context = "Советские учёные в 1960-х открыли полимеризованную воду с аномальными свойствами, которую скрывают.";

    expect(inferDeterministicStance("советские учёные в 1960-х открыли полимеризованную воду", history, context)).toBe("supports");
    expect(inferDeterministicStance("с аномальными свойствами", `${context} ${debunk}`, context)).toBe("contradicts");
    expect(inferDeterministicStance("которую скрывают", `${context} ${debunk}`, context)).toBe("contradicts");
  });

  it("does not infer contradiction from an unrelated mention", () => {
    expect(inferDeterministicStance(
      "Финляндии не существует.",
      "В публикации обсуждается признание другого государства.",
    )).toBeUndefined();
  });
});
