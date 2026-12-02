import type { AnalysisResult, Claim, Evidence } from "../shared/analysis-schema";
import { analyzeOffline } from "../shared/offline-analyzer";
import { assessEvidence, calculateResultScore, classifyAssessment, verdictForScore } from "../shared/scoring";
import { assessClaimEvidence, extractSearchClaims, type SearchClaim } from "./ai-provider";
import { aiConfigured, getConfig, webSearchConfigured } from "./config";
import { buildWebEvidence, deduplicateEvidence, isExplicitDebunk } from "./evidence";
import { SearchProviderError, searchWeb } from "./tavily-provider";

function overlappingLocalEvidence(claim: SearchClaim, offline: AnalysisResult): Evidence[] {
  const matched = offline.claims.filter((item) => claim.start < item.end && claim.end > item.start);
  return matched.flatMap((item) => item.evidence);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function fallbackResult(
  offline: AnalysisResult,
  reason: NonNullable<AnalysisResult["fallback"]>["reason"],
  message: string,
): AnalysisResult {
  return {
    ...offline,
    fallback: { from: "web", to: "offline", reason, message },
    warnings: [...offline.warnings, message],
  };
}

function explanationForClaim(claim: Claim): string {
  const { supportingStrength, contradictingStrength, independentSourceCount } = claim.sourceAssessment;
  if (claim.status === "verified") {
    return `Утверждение поддерживают ${independentSourceCount} независимых групп источников; сила подтверждения ${Math.round(supportingStrength * 100)}%.`;
  }
  if (claim.status === "contradicted") {
    return `Найденные доказательства преимущественно опровергают утверждение; сила опровержения ${Math.round(contradictingStrength * 100)}%.`;
  }
  return "Источники не дают достаточно сильного и однозначного ответа. Утверждение требует дополнительной проверки.";
}

function summaryForClaims(claims: Claim[]): string {
  const contradicted = claims.filter((claim) => claim.status === "contradicted").length;
  const verified = claims.filter((claim) => claim.status === "verified").length;
  const unverified = claims.filter((claim) => claim.status === "unverified").length;
  if (contradicted) return `Веб-проверка нашла ${contradicted} противоречивых утверждений. Подтверждено: ${verified}, недостаточно данных: ${unverified}.`;
  if (unverified) return `Подтверждено: ${verified}. Для ${unverified} утверждений доказательств пока недостаточно.`;
  return `Все ${verified} проверяемых утверждений получили подтверждение в найденных источниках.`;
}

export async function analyzeText(
  text: string,
  options: { retrievalMode: "auto" | "web" | "offline"; enhanceExplanation: boolean },
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const offline = analyzeOffline(text);
  if (options.retrievalMode === "offline") return offline;
  if (!webSearchConfigured()) {
    return fallbackResult(offline, "not_configured", "Веб-поиск не настроен — показана проверка по локальной базе.");
  }

  const config = getConfig();
  let searchClaims: SearchClaim[];
  try {
    searchClaims = await extractSearchClaims(text, offline.claims, signal);
  } catch {
    searchClaims = offline.claims.slice(0, config.maxSearchClaims).map((claim) => ({
      id: claim.id,
      text: claim.text,
      start: claim.start,
      end: claim.end,
      kind: claim.status === "opinion" ? "opinion" : "fact",
      searchQuery: claim.text,
    }));
  }

  const factualClaims = searchClaims.filter((claim) => claim.kind === "fact");
  if (!factualClaims.length) return offline;

  const searchErrors: SearchProviderError[] = [];
  const searched = await mapWithConcurrency(factualClaims, config.searchConcurrency, async (claim) => {
    try {
      const results = await searchWeb(claim.searchQuery, signal);
      return { claim, webEvidence: buildWebEvidence(claim.id, claim.text, results, text) };
    } catch (error) {
      if (error instanceof SearchProviderError) searchErrors.push(error);
      return { claim, webEvidence: [] as Evidence[] };
    }
  });

  const webSourceCount = searched.reduce((sum, item) => sum + item.webEvidence.length, 0);
  if (!webSourceCount) {
    const reason = searchErrors.length ? searchErrors[0].reason : "no_results";
    const message = reason === "no_results"
      ? "Веб-поиск не нашёл подходящих источников — показана проверка по локальной базе."
      : reason === "timeout"
        ? "Веб-поиск не успел завершиться — показана проверка по локальной базе."
        : "Веб-поиск недоступен — показана проверка по локальной базе.";
    return fallbackResult(offline, reason, message);
  }

  const sharedDebunks = searched
    .flatMap((item) => item.webEvidence)
    .filter((item) => isExplicitDebunk(item.excerpt));
  const topicEvidence = searched.flatMap((item) => item.webEvidence);
  const claimRoots = (value: string) => value
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/gu, "е")
    .match(/[\p{L}\p{N}]{5,}/gu) ?? [];
  const byClaimId = new Map(searched.map(({ claim, webEvidence }) => {
    const roots = claimRoots(claim.text);
    const inheritedTopicEvidence = topicEvidence
      .filter((item) => roots.some((root) => `${item.title} ${item.excerpt}`.toLocaleLowerCase("ru-RU").replace(/ё/gu, "е").includes(root)))
      .map((item) => ({
        ...item,
        sourceId: `${item.sourceId}-topic-${claim.id}`,
        stance: "context" as const,
        relevance: Math.min(item.relevance, 0.78),
      }));
    const inheritedDebunks = sharedDebunks.map((item) => ({
      ...item,
      sourceId: `${item.sourceId}-shared-${claim.id}`,
      stance: "contradicts" as const,
      relevance: Math.max(item.relevance, 0.82),
    }));
    return [
      claim.id,
      deduplicateEvidence([
        ...overlappingLocalEvidence(claim, offline),
        ...webEvidence,
        ...inheritedTopicEvidence,
        ...inheritedDebunks,
      ]),
    ];
  }));
  for (const claim of factualClaims) {
    if ((byClaimId.get(claim.id) ?? []).length || !/^\s*(?:они|он|она|оно|их|и\s+)/iu.test(claim.text)) continue;
    byClaimId.set(claim.id, deduplicateEvidence(sharedDebunks.map((item) => ({
      ...item,
      sourceId: `${item.sourceId}-pronoun-${claim.id}`,
      stance: "contradicts" as const,
      relevance: Math.max(item.relevance, 0.82),
    }))));
  }

  const claimsNeedingAi = factualClaims.filter((claim) => {
    const evidence = byClaimId.get(claim.id) ?? [];
    return evidence.length > 0 && classifyAssessment(assessEvidence(evidence)).status === "unverified";
  });

  const assessedItems: Awaited<ReturnType<typeof assessClaimEvidence>>["claims"] = [];
  const assessmentSummaries: string[] = [];
  let assessmentFailures = 0;
  let assessmentTimeouts = 0;
  if (options.enhanceExplanation && aiConfigured()) {
    await mapWithConcurrency(claimsNeedingAi, Math.min(4, config.maxSearchClaims), async (claim) => {
      try {
        const result = await assessClaimEvidence(
          [{ id: claim.id, text: claim.text, context: text, evidence: byClaimId.get(claim.id) ?? [] }],
          signal,
        );
        assessedItems.push(...result.claims);
        if (result.summary.trim()) assessmentSummaries.push(result.summary.trim());
      } catch (error) {
        assessmentFailures += 1;
        if (error instanceof Error && (
          error.name === "TimeoutError" ||
          error.name === "AbortError" ||
          error.message.toLowerCase().includes("timeout") ||
          signal.aborted
        )) {
          assessmentTimeouts += 1;
        }
        const message = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown AI assessment error";
        console.warn(`[factcheck] Evidence assessment failed for ${claim.id}: ${message}`);
      }
    });
  }

  const assessmentMap = new Map(assessedItems.map((item) => [item.claimId, item]));
  const claims: Claim[] = searchClaims.map((searchClaim): Claim => {
    if (searchClaim.kind === "opinion") {
      return {
        id: searchClaim.id,
        text: searchClaim.text,
        start: searchClaim.start,
        end: searchClaim.end,
        status: "opinion",
        confidence: 0.9,
        explanation: "Это оценочное суждение: его нельзя подтвердить как факт.",
        evidence: [],
        sourceAssessment: assessEvidence([]),
        entities: [],
      };
    }

    const judged = assessmentMap.get(searchClaim.id);
    const judgmentMap = new Map(judged?.evidence.map((item) => [item.sourceId, item]) ?? []);
    const evidence = (byClaimId.get(searchClaim.id) ?? []).map((item) => {
      const judgment = judgmentMap.get(item.sourceId);
      if (!judgment) return item;
      const stance = item.stance !== "context" ? item.stance : judgment.stance;
      return { ...item, stance, relevance: stance === "supports" ? judgment.relevance : Math.max(item.relevance, judgment.relevance) };
    });
    const sourceAssessment = assessEvidence(evidence);
    const classified = classifyAssessment(sourceAssessment);
    const draft: Claim = {
      id: searchClaim.id,
      text: searchClaim.text,
      start: searchClaim.start,
      end: searchClaim.end,
      ...classified,
      explanation: judged?.explanation.trim() || "Найдены веб-источники, но ИИ не добавил отдельное объяснение.",
      evidence,
      sourceAssessment,
      entities: [],
    };
    if (!judged || classified.status !== "unverified") draft.explanation = explanationForClaim(draft);
    return draft;
  });

  const score = calculateResultScore(claims);
  const webEvidence = claims.flatMap((claim) => claim.evidence.filter((item) => item.origin === "web"));
  const localEvidence = claims.flatMap((claim) => claim.evidence.filter((item) => item.origin === "local"));
  const independentWebSources = new Set(webEvidence.map((item) => item.independenceGroup)).size;
  const verified = claims.filter((claim) => claim.status === "verified").length;
  const contradicted = claims.filter((claim) => claim.status === "contradicted").length;
  const unverified = claims.filter((claim) => claim.status === "unverified").length;
  const partialFailure = searched.some((item) => !item.webEvidence.length);

  const extractionUsedAi = options.enhanceExplanation && aiConfigured();
  const aiAssessmentUsed = assessedItems.length > 0;
  const aiAssessmentComplete = claimsNeedingAi.length === 0 || (aiAssessmentUsed && assessmentFailures === 0);

  const aiWarning = options.enhanceExplanation && aiConfigured() && assessmentFailures
    ? aiAssessmentUsed
      ? `DeepSeek оценил ${assessedItems.length} из ${claimsNeedingAi.length} неоднозначных утверждений; остальные обработаны серверными правилами из-за ${assessmentTimeouts ? "таймаута" : "ошибки AI"}.`
      : assessmentTimeouts
        ? "DeepSeek не успел оценить источники: результат рассчитан серверными правилами по найденным веб-доказательствам."
        : "DeepSeek не смог оценить источники: результат рассчитан серверными правилами по найденным веб-доказательствам."
    : undefined;

  return {
    id: globalThis.crypto?.randomUUID?.() ?? `analysis-${Date.now()}`,
    createdAt: new Date().toISOString(),
    mode: {
      retrieval: localEvidence.length ? "hybrid" : "web",
      explanation: extractionUsedAi ? "ai" : "local",
    },
    score,
    verdict: verdictForScore(score),
    summary: claims.length === 1 && aiAssessmentComplete && assessmentSummaries.length === 1
      ? assessmentSummaries[0]
      : summaryForClaims(claims),
    claims,
    statistics: {
      characters: text.length,
      claims: claims.length,
      verified,
      contradicted,
      unverified,
      webSources: webEvidence.length,
      independentWebSources,
    },
    warnings: [
      "Веб-источники найдены через Tavily; выводы ограничены доступными страницами и качеством их содержимого.",
      ...(aiWarning ? [aiWarning] : []),
      ...(partialFailure ? ["Для части утверждений веб-поиск не дал результата; использованы доступные источники и локальная база."] : []),
    ],
  };
}
