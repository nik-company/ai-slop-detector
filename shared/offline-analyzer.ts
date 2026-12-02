import type { AnalysisResult, Claim, ClaimStatus, Evidence } from "./analysis-schema";
import { knowledgeBase, type KnowledgeEntry } from "./knowledge-base";
import { assessEvidence, calculateResultScore, verdictForScore } from "./scoring";

const factualCue = /\d|[«“"]|\b(?:родил|состоял|написал|является|составил|открыл|принял|согласно|обязательн|впервые|самый|единственн|точно|доказано)\w*/iu;
const opinionCue = /\b(?:я думаю|мне кажется|по моему мнению|лучший|красивый|интересный)\b/iu;

const normalize = (value: string) =>
  value
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();

function sentenceRanges(text: string) {
  const ranges: Array<{ text: string; start: number; end: number }> = [];
  const regex = /[^.!?\n]+(?:[.!?]+|$)/gu;
  for (const match of text.matchAll(regex)) {
    if (match.index === undefined) continue;
    const leading = match[0].search(/\S/u);
    if (leading < 0) continue;
    const raw = match[0].trimEnd();
    ranges.push({
      text: raw.slice(leading),
      start: match.index + leading,
      end: match.index + raw.length,
    });
  }
  return ranges;
}

function scoreEntry(sentence: string, entry: KnowledgeEntry) {
  const normalized = normalize(sentence);
  return entry.triggers.reduce(
    (score, trigger) => score + (normalized.includes(normalize(trigger)) ? 1 : 0),
    0,
  );
}

function findEntities(text: string, absoluteStart: number) {
  const entities: Claim["entities"] = [];
  const patterns: Array<{ kind: Claim["entities"][number]["kind"]; regex: RegExp }> = [
    { kind: "date", regex: /\b(?:\d{1,2}\s+[а-яё]+\s+\d{4}|\d{4})\s*(?:года|г\.)?/giu },
    { kind: "number", regex: /\b\d+(?:[.,]\d+)?\s*(?:%|°C|°|час(?:а|ов)?|минут(?:а|ы)?|км|млн)?\b/giu },
    { kind: "quote", regex: /[«“"]([^»”"]{2,})[»”"]/gu },
    { kind: "name", regex: /\b[А-ЯЁ][а-яё]+(?:\s+[А-ЯЁ][а-яё]+){1,2}\b/gu },
  ];

  for (const { kind, regex } of patterns) {
    for (const match of text.matchAll(regex)) {
      if (match.index === undefined) continue;
      const start = absoluteStart + match.index;
      const end = start + match[0].length;
      if (entities.some((item) => item.start === start && item.end === end)) continue;
      entities.push({ text: match[0], start, end, kind });
    }
  }

  return entities.sort((a, b) => a.start - b.start);
}

function evidenceFor(entry: KnowledgeEntry, stance: Evidence["stance"]): Evidence[] {
  const url = entry.evidence.url;
  const domain = url ? new URL(url).hostname.replace(/^www\./u, "") : entry.evidence.publisher;
  return [{
    sourceId: entry.id,
    title: entry.evidence.title,
    publisher: entry.evidence.publisher,
    excerpt: entry.evidence.excerpt,
    url,
    canonicalUrl: url,
    domain,
    origin: "local",
    stance,
    relevance: 1,
    snippetOnly: false,
    sourceType: "reference",
    quality: {
      level: "high",
      score: 0.82,
      reasons: ["Проверенная запись локальной учебной базы", "Есть ссылка на первоисточник"],
    },
    independenceGroup: domain,
    offline: true,
  }];
}

function classifySentence(sentence: string, entry?: KnowledgeEntry): {
  status: ClaimStatus;
  confidence: number;
  explanation: string;
  evidence: Claim["evidence"];
} {
  if (opinionCue.test(sentence) && !factualCue.test(sentence)) {
    return {
      status: "opinion",
      confidence: 0.9,
      explanation: "Это оценочное суждение: его нельзя подтвердить как факт.",
      evidence: [],
    };
  }

  if (!entry) {
    return {
      status: "unverified",
      confidence: 0.45,
      explanation: "В локальной школьной базе нет подходящего источника. Это не доказывает, что утверждение ложно.",
      evidence: [],
    };
  }

  const normalized = normalize(sentence);
  const contradiction = entry.contradicts.some((pattern) => pattern.test(sentence));
  const confirmed = entry.requiredAny.some((fact) => normalized.includes(normalize(fact)));

  if (contradiction) {
    return {
      status: "contradicted",
      confidence: 0.94,
      explanation: entry.explanation,
      evidence: evidenceFor(entry, "contradicts"),
    };
  }

  if (confirmed) {
    return {
      status: "verified",
      confidence: 0.91,
      explanation: "Формулировка согласуется с записью в локальной базе.",
      evidence: evidenceFor(entry, "supports"),
    };
  }

  return {
    status: "unverified",
    confidence: 0.56,
    explanation: `Найден близкий источник по теме «${entry.topic}», но он не подтверждает формулировку целиком.`,
    evidence: evidenceFor(entry, "context"),
  };
}

export function analyzeOffline(text: string): AnalysisResult {
  const ranges = sentenceRanges(text);
  const claims = ranges
    .filter((range) => factualCue.test(range.text) || opinionCue.test(range.text))
    .map((range, index): Claim => {
      const ranked = knowledgeBase
        .map((entry) => ({ entry, score: scoreEntry(range.text, entry) }))
        .sort((a, b) => b.score - a.score);
      const best = ranked[0]?.score >= 2 ? ranked[0].entry : undefined;
      const classified = classifySentence(range.text, best);
      return {
        id: `claim-${index + 1}`,
        text: range.text,
        start: range.start,
        end: range.end,
        ...classified,
        sourceAssessment: assessEvidence(classified.evidence),
        entities: findEntities(range.text, range.start),
      };
    });

  if (!claims.length && text.trim()) {
    const trimmed = text.trim();
    const start = text.indexOf(trimmed);
    claims.push({
      id: "claim-1",
      text: trimmed,
      start,
      end: start + trimmed.length,
      status: "unverified",
      confidence: 0.35,
      explanation: "Не удалось выделить проверяемое утверждение. Попробуйте добавить конкретные даты, имена или числа.",
      evidence: [],
      sourceAssessment: assessEvidence([]),
      entities: [],
    });
  }

  const score = calculateResultScore(claims);
  const contradicted = claims.filter((claim) => claim.status === "contradicted").length;
  const unverified = claims.filter((claim) => claim.status === "unverified").length;
  const verified = claims.filter((claim) => claim.status === "verified").length;
  const verdict = verdictForScore(score);
  const summary = contradicted
    ? `Обнаружено противоречий: ${contradicted}. Проверьте выделенные места.`
    : unverified
      ? `Не хватает источников для ${unverified} утверждений.`
      : "Проверяемые утверждения согласуются с локальными источниками.";

  return {
    id: globalThis.crypto?.randomUUID?.() ?? `analysis-${Date.now()}`,
    createdAt: new Date().toISOString(),
    mode: { retrieval: "offline", explanation: "local" },
    score,
    verdict,
    summary,
    claims,
    statistics: {
      characters: text.length,
      claims: claims.length,
      verified,
      contradicted,
      unverified,
      webSources: 0,
      independentWebSources: 0,
    },
    warnings: [
      "Проверка выполнена по небольшой демонстрационной базе. Отсутствие записи не означает, что факт ложный.",
    ],
  };
}
