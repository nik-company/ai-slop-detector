import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analysisResultSchema } from "../shared/analysis-schema";
import { createApp } from "../server/app";

type HttpResult = { status: number; body: unknown };

function request(app: Express, method: "GET" | "POST", path: string, body?: unknown): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const client = http.request({
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: payload ? {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        } : undefined,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          server.close();
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      });
      client.on("error", (error) => {
        server.close();
        reject(error);
      });
      if (payload) client.write(payload);
      client.end();
    });
    server.on("error", reject);
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function configureWeb(options: { ai?: boolean } = {}) {
  vi.stubEnv("TAVILY_API_KEY", "fake-tavily-key");
  vi.stubEnv("WEB_SEARCH_ENABLED", "true");
  vi.stubEnv("AI_API_KEY", options.ai ? "fake-ai-key" : "");
  vi.stubEnv("AI_BASE_URL", "https://ai.test/v1");
  vi.stubEnv("AI_MODEL", "test-model");
  vi.stubEnv("SEARCH_CONCURRENCY", "1");
  vi.stubEnv("MAX_SEARCH_CLAIMS", "1");
  vi.stubEnv("MAX_RESULTS_PER_CLAIM", "2");
  vi.stubEnv("DEMO_FALLBACK", "true");
}

describe("API and analyze service", () => {
  beforeEach(() => {
    vi.stubEnv("TAVILY_API_KEY", "");
    vi.stubEnv("AI_API_KEY", "");
    vi.stubEnv("WEB_SEARCH_ENABLED", "true");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reports configuration flags without exposing fake keys", async () => {
    configureWeb({ ai: true });
    const configured = await request(createApp(), "GET", "/api/health");
    expect(configured).toEqual({
      status: 200,
      body: {
        ok: true,
        localDatabaseReady: true,
        aiConfigured: true,
        model: "test-model",
        webSearchConfigured: true,
        searchProvider: "tavily",
      },
    });
    expect(JSON.stringify(configured.body)).not.toContain("fake-");

    vi.stubEnv("TAVILY_API_KEY", "");
    vi.stubEnv("AI_API_KEY", "");
    const unconfigured = await request(createApp(), "GET", "/api/health");
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body).toMatchObject({ aiConfigured: false, webSearchConfigured: false });
  });

  it("completes a Tavily plus AI flow and drops unknown AI evidence IDs", async () => {
    configureWeb({ ai: true });
    const text = "В 2026 году аппарат Альфа достиг Марса.";
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.tavily.com/search") {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-tavily-key");
        return jsonResponse({
          results: [{
            title: "Миссия аппарата Альфа",
            url: "https://space.example/history/alpha?utm_source=test",
            content: "Аппарат Альфа достиг Марса в 2026 году.",
            raw_content: "Официальная хроника сообщает: в 2026 году аппарат Альфа успешно достиг Марса.",
            score: 0.98,
            published_date: "2026-04-12",
          }],
        });
      }

      expect(url).toBe("https://ai.test/v1/chat/completions");
      const requestBody = JSON.parse(String(init?.body)) as {
        response_format?: { json_schema?: { name: string } };
      };
      if (requestBody.response_format?.json_schema?.name === "atomic_fact_claims") {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({
          claims: [{ quote: text, searchQuery: "аппарат Альфа Марс 2026", kind: "fact" }],
        }) } }] });
      }
      return jsonResponse({ choices: [{ message: { content: JSON.stringify({
        summary: "Утверждение подтверждено хроникой миссии.",
        claims: [{
          claimId: "claim-1",
          explanation: "Официальный источник прямо подтверждает дату и событие.",
          evidence: [
            { sourceId: "web-claim-1-1", stance: "supports", relevance: 0.99 },
            { sourceId: "invented-by-ai", stance: "contradicts", relevance: 1 },
          ],
        }],
      }) } }] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(createApp(), "POST", "/api/analyze", {
      text,
      retrievalMode: "web",
      enhanceExplanation: true,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(response.status).toBe(200);
    expect(result.mode).toEqual({ retrieval: "web", explanation: "ai" });
    expect(result.statistics.webSources).toBe(1);
    expect(result.statistics.independentWebSources).toBe(1);
    expect(result.claims[0]?.status).toBe("verified");
    expect(result.claims[0]?.evidence.some((item) => item.sourceId === "web-claim-1-1")).toBe(true);
    expect(result.claims.flatMap((claim) => claim.evidence).some((item) => item.sourceId === "invented-by-ai")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a deterministic contradiction when AI calls it context", async () => {
    configureWeb({ ai: true });
    const text = "Финляндии не существует.";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.tavily.com/search") {
        return jsonResponse({
          results: [{
            title: "Финляндия",
            url: "https://official.example/finland",
            content: "Финляндия является государством и членом ООН.",
            raw_content: "Финляндия является государством, членом ООН и имеет парламент и правительство.",
            score: 0.98,
            published_date: "2026-01-01",
          }],
        });
      }

      const requestBody = JSON.parse(String(init?.body)) as {
        response_format?: { json_schema?: { name: string } };
      };
      if (requestBody.response_format?.json_schema?.name === "atomic_fact_claims") {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({
          claims: [{ quote: text, searchQuery: "Финляндия государство ООН", kind: "fact" }],
        }) } }] });
      }
      return jsonResponse({ choices: [{ message: { content: JSON.stringify({
        summary: "Найдены сведения о Финляндии.",
        claims: [{
          claimId: "claim-1",
          explanation: "Источник касается Финляндии.",
          evidence: [{ sourceId: "web-claim-1-1", stance: "context", relevance: 0.8 }],
        }],
      }) } }] });
    }));

    const response = await request(createApp(), "POST", "/api/analyze", {
      text,
      retrievalMode: "web",
      enhanceExplanation: true,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(result.claims[0]?.evidence[0]?.stance).toBe("contradicts");
    expect(result.claims[0]?.sourceAssessment.contradictingStrength).toBeGreaterThan(0.55);
    expect(result.claims[0]?.status).toBe("contradicted");
    expect(result.claims[0]?.explanation).toContain("опровергают");
    expect(result.score).toBeLessThan(45);
  });

  it("uses an explicit satire debunk across a connected conspiracy narrative", async () => {
    configureWeb({ ai: true });
    vi.stubEnv("MAX_SEARCH_CLAIMS", "4");
    const text = "Настоящих птиц больше нет. Они следят за вами и заряжаются от линий электропередач.";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url === "https://api.tavily.com/search") {
        const query = String(requestBody.query);
        return jsonResponse({
          results: query.includes("сатир") ? [{
            title: "Откуда появилась теория «Птицы ненастоящие»",
            url: "https://media.example/birds-arent-real",
            content: "Движение изначально является сатирой.",
            raw_content: "Движение «Птицы ненастоящие» изначально является сатирой, пародирующей теории заговора о правительственных дронах и слежке.",
            score: 0.98,
            published_date: "2026-01-01",
          }] : [],
        });
      }

      const schemaName = (requestBody.response_format as { json_schema: { name: string } }).json_schema.name;
      if (schemaName === "atomic_fact_claims") {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ claims: [
          { quote: "Настоящих птиц больше нет.", searchQuery: "Птицы ненастоящие сатира теория заговора", kind: "fact" },
          { quote: "Они следят за вами и заряжаются от линий электропередач.", searchQuery: "птицы дроны слежка линии электропередач", kind: "fact" },
        ] }) } }] });
      }

      const claims = (requestBody.messages as Array<{ content: string }>);
      const user = JSON.parse(claims[1]!.content) as { claims: Array<{ claimId: string; evidence: Array<{ sourceId: string }> }> };
      const claim = user.claims[0]!;
      return jsonResponse({ choices: [{ message: { content: JSON.stringify({
        summary: "Нарратив описан как сатира.",
        claims: [{
          claimId: claim.claimId,
          explanation: "Источник называет движение сатирой.",
          evidence: claim.evidence.map((item) => ({ sourceId: item.sourceId, stance: "context", relevance: 0.8 })),
        }],
      }) } }] });
    }));

    const response = await request(createApp(), "POST", "/api/analyze", {
      text,
      retrievalMode: "web",
      enhanceExplanation: true,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(result.claims).toHaveLength(2);
    expect(result.claims.every((claim) => claim.status === "contradicted")).toBe(true);
    expect(result.claims.every((claim) => claim.evidence.some((item) => item.stance === "contradicts"))).toBe(true);
    expect(result.score).toBeLessThan(45);
    expect(result.verdict).toBe("risky");
  });

  it("verifies a directly evidenced OpenAI and Hugging Face incident without a second AI call", async () => {
    configureWeb({ ai: true });
    const text = "ИИ от OpenAI взломали Hugging Face.";
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url === "https://api.tavily.com/search") {
        return jsonResponse({ results: [{
          title: "The Hugging Face incident and the road ahead",
          url: "https://openai.com/index/hugging-face-incident",
          content: "OpenAI agents hacked Hugging Face infrastructure.",
          raw_content: "OpenAI подтвердила, что её ИИ-агенты взломали инфраструктуру Hugging Face.",
          score: 0.99,
          published_date: "2026-08-26",
        }] });
      }
      const schemaName = (body.response_format as { json_schema: { name: string } }).json_schema.name;
      expect(schemaName).toBe("atomic_fact_claims");
      return jsonResponse({ choices: [{ message: { content: JSON.stringify({ claims: [{
        quote: text,
        searchQuery: "OpenAI Hugging Face взлом",
        kind: "fact",
      }] }) } }] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(createApp(), "POST", "/api/analyze", {
      text,
      retrievalMode: "web",
      enhanceExplanation: true,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(result.claims[0]?.status).toBe("verified");
    expect(result.claims[0]?.sourceAssessment.supportingStrength).toBeGreaterThan(0.55);
    expect(result.claims[0]?.evidence[0]?.sourceType).toBe("primary");
    expect(result.score).toBeGreaterThan(75);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.warnings.some((warning) => warning.includes("DeepSeek не"))).toBe(false);
  });

  it("retries evidence assessment in JSON mode after an empty strict response", async () => {
    configureWeb({ ai: true });
    const text = "В 2026 году аппарат Бета достиг Венеры.";
    let assessmentAttempts = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (url === "https://api.tavily.com/search") {
        return jsonResponse({ results: [{
          title: "Миссия Бета",
          url: "https://space.example/beta",
          content: "Аппарат Бета достиг Венеры.",
          raw_content: "В отчёте обсуждается миссия аппарата Бета у Венеры, но точный итог требует оценки.",
          score: 0.85,
          published_date: "2026-01-01",
        }] });
      }
      const responseFormat = body.response_format as { type: string; json_schema?: { name: string } } | undefined;
      if (responseFormat?.json_schema?.name === "atomic_fact_claims") {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ claims: [{
          quote: text,
          searchQuery: "аппарат Бета Венера 2026",
          kind: "fact",
        }] }) } }] });
      }
      assessmentAttempts += 1;
      if (assessmentAttempts === 1) {
        expect(responseFormat).toBeUndefined();
        return jsonResponse({ choices: [{ message: { content: "" } }] });
      }
      if (assessmentAttempts === 2) {
        expect(responseFormat).toBeUndefined();
        return jsonResponse({ choices: [{ message: { content: "невалидный ответ" } }] });
      }
      expect(responseFormat?.type).toBe("json_object");
      return jsonResponse({ choices: [{ message: { content: "```json\n" + JSON.stringify({
        summary: "Источник подтверждает миссию.",
        claims: [{
          claimId: "claim-1",
          explanation: "Отчёт подтверждает достижение Венеры.",
          evidence: [{ sourceId: "web-claim-1-1", stance: "supports", relevance: 0.9 }],
        }],
      }) + "\n```" } }] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await request(createApp(), "POST", "/api/analyze", {
      text,
      retrievalMode: "web",
      enhanceExplanation: true,
    });
    const result = analysisResultSchema.parse(response.body);
    expect(assessmentAttempts).toBe(3);
    expect(result.claims[0]?.status).toBe("verified");
    expect(result.claims[0]?.evidence[0]?.stance).toBe("supports");
    expect(result.warnings.some((warning) => warning.includes("DeepSeek не"))).toBe(false);
  });

  it("falls back to a schema-valid offline result when Tavily has no results", async () => {
    configureWeb();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({ results: [] })));

    const response = await request(createApp(), "POST", "/api/analyze", {
      text: "В 2024 году школьная команда построила экспериментальный спутник.",
      retrievalMode: "web",
      enhanceExplanation: false,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(response.status).toBe(200);
    expect(result.mode).toEqual({ retrieval: "offline", explanation: "local" });
    expect(result.fallback?.reason).toBe("no_results");
    expect(result.warnings.at(-1)).toContain("не нашёл");
  });

  it("falls back on a Tavily provider failure", async () => {
    configureWeb();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => jsonResponse({ error: "unavailable" }, 503)));

    const response = await request(createApp(), "POST", "/api/analyze", {
      text: "В 2025 году тестовый аппарат достиг неизвестной планеты.",
      retrievalMode: "web",
      enhanceExplanation: false,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(response.status).toBe(200);
    expect(result.fallback?.reason).toBe("provider_error");
    expect(result.mode.retrieval).toBe("offline");
  });

  it("falls back immediately when Tavily times out", async () => {
    configureWeb();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("timeout", "TimeoutError")));
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new DOMException("aborted", "AbortError");
    }));

    const response = await request(createApp(), "POST", "/api/analyze", {
      text: "В 2026 году вымышленный прибор установил тестовый рекорд.",
      retrievalMode: "web",
      enhanceExplanation: false,
    });
    const result = analysisResultSchema.parse(response.body);

    expect(response.status).toBe(200);
    expect(result.fallback?.reason).toBe("timeout");
    expect(result.mode.retrieval).toBe("offline");
  });
});
