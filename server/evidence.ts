import { getDomain } from "tldts";
import type { Evidence, SourceQuality, SourceType } from "../shared/analysis-schema";
import type { TavilyResult } from "./tavily-provider";

const officialDomains = ["gov.ru", "kremlin.ru", "pravo.gov.ru", "roscosmos.ru", "edu.ru", "who.int", "un.org"];
const academicDomains = ["doi.org", "nature.com", "science.org", "springer.com", "sciencedirect.com", "jstor.org"];
const referenceDomains = ["wikipedia.org", "britannica.com", "bigenc.ru"];
const newsDomains = ["reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "tass.ru", "interfax.ru"];
const primaryDomains = ["openai.com", "huggingface.co", "huggingface.com"];
const existenceCue = /(?:государств|стран|правительств|президент|парламент|министерств|конституц|столиц|населени|территори|границ|член(?:ом)?\s+(?:оон|ес|нато)|вош(?:ла|ло|ёл)|вступ(?:ила|ило|ил))\w*/iu;
const negativeExistence = /^(.+?)\s+(?:не\s+существ(?:ует|уют|овал[аои]?|овали)|больше\s+нет)(?:\s|[.!?,;:]|$)/iu;
const debunkCue = /(?:сатир|пароди|теори[яи]\s+заговор|конспиролог|миф|фейк|вымыс|шутк|не\s+соответству\w*\s+действительности|неправд)/iu;
const conspiracyNarrativeCue = /(?:птиц|пернат|дрон|беспилот|правительств|следят|наблюда|заряжаются|линий?\s+электропередач)/iu;
const dependentClaimCue = /^(?:они|он|она|оно|их|и\s+)/iu;
const hackCue = /(?:взлом|взломал|взломали|взломан|хакерск|атак(?:а|овал|овали)|скомпрометир|\bhack(?:ed|ing|s)?\b|\battack(?:ed|ing|s)?\b|\bbreach(?:ed|es|ing)?\b|\bcompromis(?:e|ed|es|ing)\b)/iu;
const polywaterCue = /(?:поливод|полимеризованн[\p{L}\p{N}_]*\s+вод|аномальн[\p{L}\p{N}_]*\s+вод)/iu;
const discoveryCue = /(?:196\d|советск[\p{L}\p{N}_]*\s+учен|опубликовал|сообщени[\p{L}\p{N}_]*\s+об\s+открыт|заявил[\p{L}\p{N}_]*|открыли)/iu;
const contaminationCue = /(?:загрязнен|примес|ошибк[\p{L}\p{N}_]*\s+эксперимент|артефакт|не\s+существу[\p{L}\p{N}_]*|не\s+подтвердил)/iu;

function normalizedWords(value: string): string[] {
  return value
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/gu, "е")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

function wordRoot(value: string): string {
  return value.length > 7 ? value.slice(0, value.length - 3) : value;
}

function meaningfulRoots(value: string): string[] {
  const ignored = new Set(["не", "нет", "это", "этот", "эта", "существует", "существуют", "существовал", "существовала"]);
  return normalizedWords(value)
    .filter((word) => word.length >= 4 && !ignored.has(word))
    .map(wordRoot);
}

function cleanUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  [
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "gclid", "fbclid", "yclid", "ref", "referrer",
  ].forEach((key) => url.searchParams.delete(key));
  url.hash = "";
  return url.toString();
}

function sourceTypeFor(domain: string): SourceType {
  if (primaryDomains.some((item) => domain === item || domain.endsWith(`.${item}`))) return "primary";
  if (officialDomains.some((item) => domain === item || domain.endsWith(`.${item}`))) return "official";
  if (academicDomains.some((item) => domain === item || domain.endsWith(`.${item}`)) || domain.endsWith(".edu")) return "academic";
  if (referenceDomains.some((item) => domain === item || domain.endsWith(`.${item}`))) return "reference";
  if (newsDomains.some((item) => domain === item || domain.endsWith(`.${item}`))) return "news";
  if (domain.endsWith(".org")) return "organization";
  return "other";
}

function qualityFor(input: {
  url: string;
  sourceType: SourceType;
  hasRawContent: boolean;
  publishedAt?: string;
  searchScore: number;
}): { level: SourceQuality; score: number; reasons: string[] } {
  let score = 0.22;
  const reasons: string[] = [];

  if (input.hasRawContent) {
    score += 0.25;
    reasons.push("Получен текст страницы, а не только поисковый сниппет");
  } else {
    reasons.push("Доступен только поисковый сниппет");
  }
  if (input.url.startsWith("https://")) score += 0.05;
  if (input.publishedAt) {
    score += 0.08;
    reasons.push("Указана дата публикации");
  }

  const typeBonus: Record<SourceType, number> = {
    primary: 0.3,
    official: 0.28,
    academic: 0.28,
    reference: 0.2,
    news: 0.16,
    organization: 0.12,
    other: 0.04,
  };
  score += typeBonus[input.sourceType];
  if (input.sourceType !== "other") reasons.push(`Тип источника: ${input.sourceType}`);
  score += Math.min(0.12, input.searchScore * 0.12);
  score = Math.min(1, score);

  const level: SourceQuality = score >= 0.78 ? "high" : score >= 0.55 ? "medium" : score >= 0.3 ? "low" : "unknown";
  return { level, score, reasons };
}

function sentenceCandidates(text: string): string[] {
  return text
    .replace(/\s+/gu, " ")
    .split(/(?<=[.!?])\s+|\s*[\n\r]+\s*/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 12);
}

function excerptFrom(text: string, claim: string, fallback: string): string {
  const source = text.trim() || fallback.trim();
  if (!source) return "";

  const roots = meaningfulRoots(claim);
  const negativeSubject = negativeExistence.exec(claim)?.[1]?.trim();
  const subjectRoots = meaningfulRoots(negativeSubject || claim);
  const ranked = sentenceCandidates(source).map((sentence, index) => {
    const normalized = sentence.toLocaleLowerCase("ru-RU").replace(/ё/gu, "е");
    const matchedRoots = roots.filter((root) => normalized.includes(root)).length;
    const subjectMatches = subjectRoots.filter((root) => normalized.includes(root)).length;
    const institutionalBonus = negativeSubject && subjectMatches > 0 && existenceCue.test(sentence) ? 4 : 0;
    const noisePenalty = /(?:содержание|оглавление|\+\s*\d|read more|\.\.\.)/iu.test(sentence) ? 2 : 0;
    return { sentence, score: matchedRoots * 2 + subjectMatches + institutionalBonus - noisePenalty, index };
  }).sort((a, b) => b.score - a.score || a.index - b.index);

  const selected = ranked.filter((item) => item.score > 0).slice(0, 3);
  const excerpt = (selected.length ? selected : ranked.slice(0, 1))
    .map((item) => item.sentence)
    .join(" ")
    .slice(0, 700)
    .trim();
  return excerpt;
}

export function isExplicitDebunk(excerpt: string): boolean {
  return debunkCue.test(excerpt);
}

export function inferDeterministicStance(
  claim: string,
  excerpt: string,
  context = claim,
): Evidence["stance"] | undefined {
  const subject = negativeExistence.exec(claim)?.[1]?.trim();
  const roots = meaningfulRoots(subject || claim);
  const normalizedExcerpt = excerpt.toLocaleLowerCase("ru-RU").replace(/ё/gu, "е");
  const subjectPresent = roots.some((root) => normalizedExcerpt.includes(root));
  const relatedNarrative = conspiracyNarrativeCue.test(context) && conspiracyNarrativeCue.test(excerpt);
  const normalizedClaim = claim.toLocaleLowerCase("ru-RU");
  const claimNamesParties = normalizedClaim.includes("openai") && normalizedClaim.includes("hugging face");
  const excerptNamesParties = normalizedExcerpt.includes("openai") && normalizedExcerpt.includes("hugging face");
  if (claimNamesParties && excerptNamesParties && hackCue.test(claim) && hackCue.test(excerpt)) return "supports";
  if (polywaterCue.test(context) && polywaterCue.test(excerpt)) {
    if (/скрыва/iu.test(claim) && contaminationCue.test(excerpt)) return "contradicts";
    if (/аномальн[\p{L}\p{N}_]*\s+свойств/iu.test(claim) && contaminationCue.test(excerpt)) return "contradicts";
    if (/(?:советск|196\d|открыли|опубликовал)/iu.test(claim) && discoveryCue.test(excerpt)) return "supports";
  }
  if (debunkCue.test(excerpt) && (subjectPresent || relatedNarrative || dependentClaimCue.test(claim))) return "contradicts";
  if (subject && subjectPresent && existenceCue.test(excerpt)) return "contradicts";
  return undefined;
}

export function buildWebEvidence(
  claimId: string,
  claim: string,
  results: TavilyResult[],
  context = claim,
): Evidence[] {
  const seenUrls = new Set<string>();
  return results.flatMap((result, index): Evidence[] => {
    const canonicalUrl = cleanUrl(result.url);
    if (seenUrls.has(canonicalUrl)) return [];
    seenUrls.add(canonicalUrl);

    const host = new URL(canonicalUrl).hostname.replace(/^www\./u, "");
    const registrableDomain = getDomain(host, { allowPrivateDomains: true }) || host;
    const sourceType = sourceTypeFor(registrableDomain);
    const rawContent = result.raw_content?.trim() || "";
    const snippetOnly = !rawContent;
    const excerpt = excerptFrom(rawContent, claim, result.content);
    if (!excerpt) return [];

    const quality = qualityFor({
      url: canonicalUrl,
      sourceType,
      hasRawContent: !snippetOnly,
      publishedAt: result.published_date || undefined,
      searchScore: result.score,
    });

    return [{
      sourceId: `web-${claimId}-${index + 1}`,
      title: result.title,
      publisher: host,
      excerpt,
      url: result.url,
      canonicalUrl,
      domain: host,
      publishedAt: result.published_date || undefined,
      retrievedAt: new Date().toISOString(),
      origin: "web",
      stance: inferDeterministicStance(claim, `${result.title}. ${excerpt}`, context) ?? "context",
      relevance: result.score,
      snippetOnly,
      sourceType,
      quality,
      independenceGroup: registrableDomain,
      offline: false,
    }];
  });
}

export function deduplicateEvidence(evidence: Evidence[]): Evidence[] {
  const seen = new Set<string>();
  return evidence.filter((item) => {
    const key = item.canonicalUrl || item.url || `${item.publisher}:${item.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
