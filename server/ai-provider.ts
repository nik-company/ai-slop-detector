import { z } from "zod";
import type { Claim, Evidence, EvidenceStance } from "../shared/analysis-schema";
import { getConfig } from "./config";

const extractedClaimSchema = z.object({
  quote: z.string().min(1),
  searchQuery: z.string().min(3),
  kind: z.enum(["fact", "opinion"]),
});

const extractedClaimsResponseSchema = z.object({
  claims: z.array(extractedClaimSchema),
});

const evidenceJudgmentSchema = z.object({
  sourceId: z.string(),
  stance: z.enum(["supports", "contradicts", "context"]),
  relevance: z.number().min(0).max(1),
});

const assessedClaimSchema = z.object({
  claimId: z.string(),
  explanation: z.string().catch(""),
  evidence: z.array(evidenceJudgmentSchema),
});

const assessmentResponseSchema = z.object({
  summary: z.string().catch(""),
  claims: z.array(assessedClaimSchema),
});

export type SearchClaim = {
  id: string;
  text: string;
  start: number;
  end: number;
  kind: "fact" | "opinion";
  searchQuery: string;
};

export type AssessedClaim = {
  claimId: string;
  explanation: string;
  evidence: Array<{ sourceId: string; stance: EvidenceStance; relevance: number }>;
};

function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
}

function parseJsonContent(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(unfenced.slice(start, end + 1));
    throw new Error("AI provider returned invalid JSON");
  }
}

function messageText(message?: {
  content?: string | Array<{ type?: string; text?: string }> | null;
  reasoning_content?: string | null;
}): string {
  if (typeof message?.content === "string" && message.content.trim()) return message.content;
  if (Array.isArray(message?.content)) {
    const joined = message.content.map((item) => item.text ?? "").join("").trim();
    if (joined) return joined;
  }
  return message?.reasoning_content?.trim() || "";
}

async function requestPlainText(input: {
  system: string;
  user: unknown;
  signal: AbortSignal;
  maxTokens: number;
}): Promise<string> {
  const config = getConfig();
  const combined = AbortSignal.any([input.signal, AbortSignal.timeout(config.aiTimeoutMs)]);
  const response = await fetch(chatCompletionsUrl(config.aiBaseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.aiApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.aiModel,
      temperature: 0.05,
      max_tokens: input.maxTokens,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: JSON.stringify(input.user) },
      ],
    }),
    signal: combined,
  });
  if (!response.ok) throw new Error(`AI provider returned ${response.status}`);
  const provider = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null; reasoning_content?: string | null } }>;
  };
  const raw = messageText(provider.choices?.[0]?.message);
  if (!raw) throw new Error("AI provider returned an empty response");
  return raw;
}

function normalizeAssessment(value: unknown, claims: Array<{ id: string }>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.claims)) return record;
  const onlyClaim = claims[0];
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  return {
    summary: typeof record.summary === "string" ? record.summary : "",
    claims: onlyClaim ? [{
      claimId: typeof record.claimId === "string" ? record.claimId : onlyClaim.id,
      explanation: typeof record.explanation === "string" ? record.explanation : "",
      evidence,
    }] : [],
  };
}

function parseAssessmentLines(
  raw: string,
  claims: Array<{ id: string; evidence: Evidence[] }>,
): z.infer<typeof assessmentResponseSchema> {
  try {
    return assessmentResponseSchema.parse(normalizeAssessment(parseJsonContent(raw), claims));
  } catch {
    const summary = raw.match(/^\s*SUMMARY\s*[:|\t]\s*(.+)$/imu)?.[1]?.trim() ?? "";
    const explanation = raw.match(/^\s*EXPLANATION\s*[:|\t]\s*(.+)$/imu)?.[1]?.trim() ?? "";
    const claim = claims[0];
    if (!claim) throw new Error("AI assessment has no claim");
    const evidence = claim.evidence.flatMap((item) => {
      const escaped = item.sourceId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const line = raw.match(new RegExp(`^.*${escaped}.*$`, "imu"))?.[0]
        ?? raw.match(new RegExp(`^.*${escaped.split("-").slice(0, 3).join("-")}.*$`, "imu"))?.[0];
      if (!line) return [];
      const stance = line.match(/\b(supports?|support|verified|подтвержда\w*|contradicts?|contradiction|refutes?|опроверга\w*|context|unclear|insufficient)\b/iu)?.[1]?.toLowerCase();
      const normalizedStance = stance && /^(?:support|verified|подтвержда)/iu.test(stance)
        ? "supports"
        : stance && /^(?:contradict|refut|опроверга)/iu.test(stance)
          ? "contradicts"
          : stance ? "context" : undefined;
      if (!normalizedStance) return [];
      const numeric = line.match(/(?:^|[|\t; ])(0(?:\.\d+)?|1(?:\.0+)?|\d{1,3}%)(?:$|[|\t; ])/u)?.[1];
      const relevance = numeric?.endsWith("%")
        ? Number(numeric.slice(0, -1)) / 100
        : Number(numeric ?? 0.8);
      return [{ sourceId: item.sourceId, stance: normalizedStance, relevance: Math.max(0, Math.min(1, relevance)) }];
    });
    if (!evidence.length) throw new Error("AI provider returned no parseable evidence judgments");
    return assessmentResponseSchema.parse({
      summary,
      claims: [{ claimId: claim.id, explanation, evidence }],
    });
  }
}

async function requestStructured<T>(input: {
  schemaName: string;
  jsonSchema: object;
  zodSchema: z.ZodType<T>;
  normalize?: (value: unknown) => unknown;
  formats?: Array<"schema" | "object" | "plain">;
  system: string;
  user: unknown;
  signal: AbortSignal;
  maxTokens: number;
}): Promise<T> {
  const config = getConfig();
  const request = async (format: "schema" | "object" | "plain"): Promise<T> => {
    const combined = AbortSignal.any([input.signal, AbortSignal.timeout(config.aiTimeoutMs)]);
    const payload: Record<string, unknown> = {
      model: config.aiModel,
      temperature: 0.05,
      max_tokens: input.maxTokens,
      messages: [
        { role: "system", content: `${input.system}\nНе оставляй строки пустыми. Ответ должен быть одним JSON-объектом без markdown.` },
        { role: "user", content: JSON.stringify(input.user) },
      ],
    };
    if (format === "schema") {
      payload.response_format = {
        type: "json_schema",
        json_schema: { name: input.schemaName, strict: true, schema: input.jsonSchema },
      };
    } else if (format === "object") {
      payload.response_format = { type: "json_object" };
    }

    const response = await fetch(chatCompletionsUrl(config.aiBaseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.aiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: combined,
    });
    if (!response.ok) throw new Error(`AI provider returned ${response.status}`);
    const provider = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null; reasoning_content?: string | null } }>;
    };
    const raw = messageText(provider.choices?.[0]?.message);
    if (!raw) throw new Error("AI provider returned an empty response");
    const parsed = parseJsonContent(raw);
    return input.zodSchema.parse(input.normalize ? input.normalize(parsed) : parsed);
  };

  let lastError: unknown;
  for (const format of input.formats ?? (["schema", "object", "plain"] as const)) {
    try {
      return await request(format);
    } catch (error) {
      lastError = error;
      if (input.signal.aborted) throw error;
    }
  }
  throw lastError;
}

function expandCompoundClaims(text: string, claims: SearchClaim[], limit: number): SearchClaim[] {
  const expanded = claims.flatMap((claim): SearchClaim[] => {
    const hidden = claim.text.match(/,\s*((?:котор(?:ую|ый|ое|ые)|что)\s+скрыва\w*[^.!?]*)/iu);
    if (!hidden?.index || !hidden[1]) return [claim];

    const beforeHidden = claim.text.slice(0, hidden.index).trimEnd();
    const property = beforeHidden.match(/\s+(с\s+[^,]+)$/iu);
    const subject = claim.text.match(/[«“"]([^»”"]+)[»”"]/u)?.[1] ?? beforeHidden;
    const parts: SearchClaim[] = [];

    if (property?.index !== undefined && property[1]) {
      const baseText = beforeHidden.slice(0, property.index).trimEnd();
      if (baseText) {
        const start = claim.start + claim.text.indexOf(baseText);
        parts.push({ ...claim, text: baseText, start, end: start + baseText.length, searchQuery: `${baseText} история научные источники` });
      }
      const propertyText = property[1];
      const propertyStart = claim.start + claim.text.indexOf(propertyText);
      parts.push({
        ...claim,
        text: propertyText,
        start: propertyStart,
        end: propertyStart + propertyText.length,
        searchQuery: `${subject} ${propertyText} загрязнение эксперимент опровержение`,
      });
    } else if (beforeHidden) {
      const start = claim.start + claim.text.indexOf(beforeHidden);
      parts.push({ ...claim, text: beforeHidden, start, end: start + beforeHidden.length });
    }

    const hiddenText = hidden[1];
    const hiddenStart = claim.start + claim.text.indexOf(hiddenText);
    parts.push({
      ...claim,
      text: hiddenText,
      start: hiddenStart,
      end: hiddenStart + hiddenText.length,
      kind: "fact",
      searchQuery: `${subject} намеренно скрывали сокрытие доказательства`,
    });
    return parts;
  });

  return expanded
    .sort((a, b) => a.start - b.start)
    .slice(0, limit)
    .map((claim, index) => ({ ...claim, id: `claim-${index + 1}` }));
}

function locateClaims(text: string, items: z.infer<typeof extractedClaimSchema>[], limit: number): SearchClaim[] {
  const candidates = items.flatMap((item, index): SearchClaim[] => {
    const start = text.indexOf(item.quote);
    if (start < 0) return [];
    return [{
      id: `claim-${index + 1}`,
      text: item.quote,
      start,
      end: start + item.quote.length,
      kind: item.kind,
      searchQuery: item.searchQuery.trim(),
    }];
  }).sort((a, b) => a.start - b.start || b.end - a.end);

  const accepted: SearchClaim[] = [];
  for (const candidate of candidates) {
    if (accepted.some((item) => candidate.start < item.end && candidate.end > item.start)) continue;
    accepted.push({ ...candidate, id: `claim-${accepted.length + 1}` });
    if (accepted.length >= limit) break;
  }
  return accepted;
}

export async function extractSearchClaims(
  text: string,
  fallback: Claim[],
  signal: AbortSignal,
): Promise<SearchClaim[]> {
  const config = getConfig();
  if (!config.aiApiKey) {
    const fallbackClaims = fallback.slice(0, config.maxSearchClaims).map((claim) => ({
      id: claim.id,
      text: claim.text,
      start: claim.start,
      end: claim.end,
      kind: claim.status === "opinion" ? "opinion" as const : "fact" as const,
      searchQuery: claim.text,
    }));
    return expandCompoundClaims(text, fallbackClaims, config.maxSearchClaims);
  }

  const jsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      claims: {
        type: "array",
        maxItems: config.maxSearchClaims,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            quote: { type: "string" },
            searchQuery: { type: "string" },
            kind: { type: "string", enum: ["fact", "opinion"] },
          },
          required: ["quote", "searchQuery", "kind"],
        },
      },
    },
    required: ["claims"],
  };

  try {
    const parsed = await requestStructured({
      schemaName: "atomic_fact_claims",
      jsonSchema,
      zodSchema: extractedClaimsResponseSchema,
      system: `Ты выделяешь атомарные проверяемые утверждения для фактчека. quote обязан быть точной непрерывной цитатой из исходного текста без изменений. Разделяй составные утверждения на непересекающиеся точные цитаты. Относительную часть вроде «которую скрывают» можно выделить отдельно, но searchQuery обязан раскрыть её субъект из полного текста, например «поливода скрывали доказательства». Не смешивай исторический факт заявления об открытии, реальность заявленных свойств и утверждение о сокрытии: это разные проверяемые тезисы. Никогда не создавай отдельный claim, начинающийся с обычного местоимения («они», «он», «она»), если теряется субъект; сохраняй предложение целиком. searchQuery должен раскрывать местоимения и искать первичные, проверяющие или разоблачающие источники. Для конспирологического нарратива ищи его происхождение и фактчеки. Мнения помечай opinion. Верни не больше ${config.maxSearchClaims} элементов и только JSON.`,
      user: { text },
      signal,
      maxTokens: 1_500,
    });
    const located = locateClaims(text, parsed.claims, config.maxSearchClaims);
    if (located.length) return expandCompoundClaims(text, located, config.maxSearchClaims);
  } catch {
    // The deterministic fallback below preserves a usable analysis.
  }

  const fallbackClaims = fallback.slice(0, config.maxSearchClaims).map((claim) => ({
    id: claim.id,
    text: claim.text,
    start: claim.start,
    end: claim.end,
    kind: claim.status === "opinion" ? "opinion" as const : "fact" as const,
    searchQuery: claim.text,
  }));
  return expandCompoundClaims(text, fallbackClaims, config.maxSearchClaims);
}

export async function assessClaimEvidence(
  claims: Array<{ id: string; text: string; context?: string; evidence: Evidence[] }>,
  signal: AbortSignal,
): Promise<{ summary: string; claims: AssessedClaim[] }> {
  const config = getConfig();
  if (!config.aiApiKey) throw new Error("AI is not configured");

  const jsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      summary: { type: "string" },
      claims: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            claimId: { type: "string" },
            explanation: { type: "string" },
            evidence: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  sourceId: { type: "string" },
                  stance: { type: "string", enum: ["supports", "contradicts", "context"] },
                  relevance: { type: "number", minimum: 0, maximum: 1 },
                },
                required: ["sourceId", "stance", "relevance"],
              },
            },
          },
          required: ["claimId", "explanation", "evidence"],
        },
      },
    },
    required: ["summary", "claims"],
  };

  const userPayload = {
    claims: claims.map((claim) => ({
      claimId: claim.id,
      text: claim.text,
      context: claim.context,
      evidence: claim.evidence.map((item) => ({
        sourceId: item.sourceId,
        title: item.title,
        publisher: item.publisher,
        excerpt: item.excerpt.slice(0, 320),
        quality: item.quality,
        snippetOnly: item.snippetOnly,
      })),
    })),
  };
  const analysisInstructions = "Ты — аналитик доказательств фактчекера. Оцени каждый источник только по переданной выдержке. Различай исторический факт заявления, доказанность явления и утверждение о намеренном сокрытии. Сокрытие требует прямых данных. Простое повторение тезиса не является подтверждением. supports — источник сообщает тезис как достоверный факт; contradicts — источник логически несовместим с тезисом; context — лишь касается темы. Не придумывай источники.";

  let parsed: z.infer<typeof assessmentResponseSchema>;
  try {
    const raw = await requestPlainText({
      system: `${analysisInstructions}\nОтветь строго строками без JSON и markdown:\nSUMMARY | краткий итог\nEXPLANATION | конкретное объяснение claim\nSOURCE | sourceId | supports/contradicts/context | число 0..1\nПовтори SOURCE для каждого переданного sourceId.`,
      user: userPayload,
      signal,
      maxTokens: 500,
    });
    parsed = parseAssessmentLines(raw, claims);
  } catch {
    parsed = await requestStructured({
      schemaName: "evidence_assessment",
      jsonSchema,
      zodSchema: assessmentResponseSchema,
      formats: ["plain", "object", "schema"],
      normalize: (value) => normalizeAssessment(value, claims),
      system: `${analysisInstructions} Оцени каждый sourceId ровно один раз. В explanation прямо напиши, что подтверждается, опровергается или не доказано. Ответ — только JSON.`,
      user: userPayload,
      signal,
      maxTokens: 800,
    });
  }

  const validClaims = new Map(claims.map((claim) => [claim.id, new Set(claim.evidence.map((item) => item.sourceId))]));
  return {
    summary: parsed.summary,
    claims: parsed.claims.flatMap((claim): AssessedClaim[] => {
      const validEvidence = validClaims.get(claim.claimId);
      if (!validEvidence) return [];
      return [{
        claimId: claim.claimId,
        explanation: claim.explanation,
        evidence: claim.evidence.filter((item) => validEvidence.has(item.sourceId)),
      }];
    }),
  };
}
