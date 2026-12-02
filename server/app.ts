import express from "express";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRequestSchema, analysisResultSchema } from "../shared/analysis-schema";
import { analyzeText } from "./analyze-service";
import { aiConfigured, getConfig, webSearchConfigured } from "./config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));

  app.get("/api/health", (_request, response) => {
    const config = getConfig();
    response.json({
      ok: true,
      localDatabaseReady: true,
      aiConfigured: aiConfigured(),
      model: config.aiModel,
      webSearchConfigured: webSearchConfigured(),
      searchProvider: "tavily",
    });
  });

  const analyzeLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Слишком много проверок. Подождите минуту и повторите." },
  });

  app.post("/api/analyze", analyzeLimiter, async (request, response) => {
    const parsed = analyzeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Введите от 20 до 20 000 символов." });
      return;
    }

    const config = getConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.analysisTimeoutMs);
    request.on("aborted", () => controller.abort());

    try {
      const result = await analyzeText(parsed.data.text, parsed.data, controller.signal);
      response.json(analysisResultSchema.parse(result));
    } catch (error) {
      if (!config.demoFallback) {
        response.status(502).json({ error: "Онлайн-проверка сейчас недоступна. Повторите попытку позже." });
        return;
      }

      try {
        const fallback = await analyzeText(
          parsed.data.text,
          { retrievalMode: "offline", enhanceExplanation: false },
          new AbortController().signal,
        );
        response.json({
          ...fallback,
          fallback: {
            from: "web",
            to: "offline",
            reason: controller.signal.aborted ? "timeout" : "provider_error",
            message: "Онлайн-проверка прервана — показан результат по локальной базе.",
          },
          warnings: [...fallback.warnings, "Онлайн-проверка прервана — показан результат по локальной базе."],
        });
      } catch {
        response.status(500).json({ error: "Не удалось выполнить проверку." });
      }
    } finally {
      clearTimeout(timer);
    }
  });

  return app;
}

export function serveProduction(app: express.Express) {
  const dist = path.resolve(__dirname, "../dist");
  app.use(express.static(dist));
  app.use((request, response, next) => {
    if (request.method !== "GET" || request.path.startsWith("/api/")) {
      next();
      return;
    }
    response.sendFile(path.join(dist, "index.html"));
  });
}
