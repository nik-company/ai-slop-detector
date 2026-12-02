import { z } from "zod";

const integerFromEnv = (value: string | undefined, fallback: number, minimum: number, maximum: number) =>
  z.coerce.number().int().min(minimum).max(maximum).catch(fallback).parse(value);

const booleanFromEnv = (value: string | undefined, fallback: boolean) =>
  value === undefined ? fallback : value.toLowerCase() !== "false";

export type AppConfig = ReturnType<typeof getConfig>;

export function getConfig() {
  return {
    aiApiKey: process.env.AI_API_KEY?.trim() || "",
    aiBaseUrl: process.env.AI_BASE_URL?.trim() || "https://codexcode.tech/v1",
    aiModel: process.env.AI_MODEL?.trim() || "deepseek-flash",
    tavilyApiKey: process.env.TAVILY_API_KEY?.trim() || "",
    webSearchEnabled: booleanFromEnv(process.env.WEB_SEARCH_ENABLED, true),
    searchTimeoutMs: integerFromEnv(process.env.SEARCH_TIMEOUT_MS, 7_000, 1_000, 30_000),
    aiTimeoutMs: integerFromEnv(process.env.AI_TIMEOUT_MS, 30_000, 1_000, 60_000),
    analysisTimeoutMs: integerFromEnv(process.env.ANALYSIS_TIMEOUT_MS, 60_000, 3_000, 90_000),
    maxSearchClaims: integerFromEnv(process.env.MAX_SEARCH_CLAIMS, 5, 1, 8),
    maxResultsPerClaim: integerFromEnv(process.env.MAX_RESULTS_PER_CLAIM, 5, 1, 10),
    searchConcurrency: integerFromEnv(process.env.SEARCH_CONCURRENCY, 3, 1, 5),
    demoFallback: process.env.DEMO_FALLBACK !== "false",
  };
}

export function webSearchConfigured(): boolean {
  const config = getConfig();
  return config.webSearchEnabled && Boolean(config.tavilyApiKey);
}

export function aiConfigured(): boolean {
  return Boolean(getConfig().aiApiKey);
}
