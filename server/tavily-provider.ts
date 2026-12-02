import { LRUCache } from "lru-cache";
import { z } from "zod";
import { getConfig } from "./config";

const tavilyResultSchema = z.object({
  title: z.string().catch("Без названия"),
  url: z.string().url(),
  content: z.string().catch(""),
  raw_content: z.string().nullable().optional(),
  score: z.number().min(0).max(1).catch(0.5),
  published_date: z.string().nullable().optional(),
});

const tavilyResponseSchema = z.object({
  results: z.array(tavilyResultSchema).catch([]),
});

export type TavilyResult = z.infer<typeof tavilyResultSchema>;

const cache = new LRUCache<string, TavilyResult[]>({
  max: 200,
  ttl: 15 * 60 * 1_000,
});

export class SearchProviderError extends Error {
  constructor(
    public readonly reason: "network" | "timeout" | "provider_error",
    message: string,
  ) {
    super(message);
  }
}

export async function searchWeb(query: string, signal: AbortSignal): Promise<TavilyResult[]> {
  const config = getConfig();
  const cacheKey = query.trim().toLocaleLowerCase("ru-RU");
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const timeout = AbortSignal.timeout(config.searchTimeoutMs);
  const combined = AbortSignal.any([signal, timeout]);

  try {
    const response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.tavilyApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query,
        search_depth: "advanced",
        max_results: config.maxResultsPerClaim,
        include_raw_content: "text",
        include_answer: false,
        include_images: false,
        include_favicon: false,
        topic: "general",
      }),
      signal: combined,
    });

    if (!response.ok) {
      throw new SearchProviderError("provider_error", `Tavily returned ${response.status}`);
    }

    const parsed = tavilyResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new SearchProviderError("provider_error", "Tavily returned an invalid response");
    }

    cache.set(cacheKey, parsed.data.results);
    return parsed.data.results;
  } catch (error) {
    if (error instanceof SearchProviderError) throw error;
    if (combined.aborted) {
      throw new SearchProviderError("timeout", "Tavily search timed out");
    }
    throw new SearchProviderError("network", "Tavily search failed");
  }
}
