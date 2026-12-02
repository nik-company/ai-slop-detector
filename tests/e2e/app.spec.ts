import { expect, test } from "@playwright/test";

const example = "Юрий Гагарин впервые полетел в космос 12 апреля 1963 года. Его полёт длился 5 часов. Роман «Война и мир» написал Фёдор Достоевский.";

const webResult = {
  id: "e2e-analysis",
  createdAt: "2026-10-31T12:00:00.000Z",
  mode: { retrieval: "hybrid", explanation: "ai" },
  score: 14,
  verdict: "risky",
  summary: "Найденные источники опровергают ключевое утверждение.",
  claims: [{
    id: "claim-1",
    text: "Юрий Гагарин впервые полетел в космос 12 апреля 1963 года.",
    start: 0,
    end: 62,
    status: "contradicted",
    confidence: 0.88,
    explanation: "Официальная хроника указывает 12 апреля 1961 года.",
    evidence: [{
      sourceId: "web-1",
      title: "Первый полёт человека в космос",
      publisher: "Роскосмос",
      excerpt: "12 апреля 1961 года Юрий Гагарин совершил первый полёт человека в космос.",
      url: "https://www.roscosmos.ru/22011/",
      canonicalUrl: "https://www.roscosmos.ru/22011/",
      domain: "roscosmos.ru",
      publishedAt: "2026-04-12",
      retrievedAt: "2026-10-31T12:00:00.000Z",
      origin: "web",
      stance: "contradicts",
      relevance: 0.98,
      snippetOnly: false,
      sourceType: "official",
      quality: { level: "high", score: 0.91, reasons: ["Получен текст страницы", "Официальный источник"] },
      independenceGroup: "roscosmos.ru",
      offline: false,
    }],
    sourceAssessment: {
      sourceCount: 1,
      independentSourceCount: 1,
      supportingStrength: 0,
      contradictingStrength: 0.88,
      quality: "high",
    },
    entities: [],
  }],
  statistics: {
    characters: example.length,
    claims: 1,
    verified: 0,
    contradicted: 1,
    unverified: 0,
    webSources: 1,
    independentWebSources: 1,
  },
  warnings: ["Веб-источники найдены через Tavily."],
};

test("shows a web verdict with transparent source evidence", async ({ page }) => {
  await page.route("**/api/analyze", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(webResult) });
  });
  await page.goto("/");
  await page.getByLabel("Ответ нейросети").fill(example);
  await page.getByRole("button", { name: "Проверить ответ" }).click();

  await expect(page.getByRole("heading", { name: "Есть серьёзные сомнения" })).toBeVisible();
  await expect(page.getByText("Веб + локальная база", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Первый полёт человека в космос" })).toBeVisible();
  await expect(page.getByText("roscosmos.ru", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Открыть источник" })).toHaveAttribute("href", "https://www.roscosmos.ru/22011/");
});

test("shows an explicit offline fallback notice", async ({ page }) => {
  const fallback = {
    ...webResult,
    mode: { retrieval: "offline", explanation: "local" },
    fallback: {
      from: "web",
      to: "offline",
      reason: "timeout",
      message: "Веб-поиск не успел завершиться — показана локальная проверка.",
    },
  };
  await page.route("**/api/analyze", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fallback) });
  });
  await page.goto("/");
  await page.getByLabel("Ответ нейросети").fill(example);
  await page.getByRole("button", { name: "Проверить ответ" }).click();

  await expect(page.getByText("Переключились на локальную проверку")).toBeVisible();
  await expect(page.getByText("Веб-поиск не успел завершиться — показана локальная проверка.")).toBeVisible();
});

test("hero action is visible and the page does not overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Проверить ответ" })).toBeInViewport();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow).toBe(false);
});

test("mobile web evidence does not overflow", async ({ page }) => {
  await page.route("**/api/analyze", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(webResult) });
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/");
  await page.getByLabel("Ответ нейросети").fill(example);
  await page.getByRole("button", { name: "Проверить ответ" }).click();
  await expect(page.getByRole("heading", { name: "Первый полёт человека в космос" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow).toBe(false);
});
