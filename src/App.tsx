import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AnalysisResult,
  Claim,
  ClaimStatus,
  EvidenceStance,
  SourceQuality,
  SourceType,
} from "../shared/analysis-schema";
import { analysisResultSchema } from "../shared/analysis-schema";
import { offlineSourceCount } from "../shared/knowledge-base";
import { analyzeOffline } from "../shared/offline-analyzer";

const MIN_TEXT_LENGTH = 20;
const MAX_TEXT_LENGTH = 20_000;

const exampleText =
  "Юрий Гагарин впервые полетел в космос 12 апреля 1963 года. Его полёт длился 5 часов. Роман «Война и мир» написал Фёдор Достоевский. Согласно статье 43 Конституции России, высшее образование обязательно для каждого гражданина.";

const statusCopy: Record<ClaimStatus, { label: string; short: string }> = {
  verified: { label: "Подтверждено", short: "Источники поддерживают утверждение" },
  contradicted: { label: "Противоречие", short: "Источники говорят иначе" },
  unverified: { label: "Недостаточно данных", short: "Нужно проверить отдельно" },
  opinion: { label: "Мнение", short: "Не является проверяемым фактом" },
};

const verdictCopy: Record<AnalysisResult["verdict"], string> = {
  trusted: "Высокое доверие",
  review: "Нужна проверка",
  risky: "Есть серьёзные сомнения",
};

const retrievalModeCopy: Record<AnalysisResult["mode"]["retrieval"], string> = {
  web: "Веб-проверка",
  hybrid: "Веб + локальная база",
  offline: "Локальная проверка",
};

const stanceCopy: Record<EvidenceStance, string> = {
  supports: "Поддерживает",
  contradicts: "Противоречит",
  context: "Даёт контекст",
};

const sourceTypeCopy: Record<SourceType, string> = {
  primary: "Первоисточник",
  official: "Официальный источник",
  academic: "Научная публикация",
  reference: "Справочный материал",
  news: "Новостное издание",
  organization: "Организация",
  other: "Другой тип",
};

const qualityCopy: Record<SourceQuality, string> = {
  high: "высокое",
  medium: "среднее",
  low: "низкое",
  unknown: "не определено",
};

type SavedHallucination = {
  id: string;
  claim: string;
  correction: string;
  createdAt: string;
};

type SpeechRecognitionEventLike = { results: ArrayLike<{ 0: { transcript: string } }> };
type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
};
type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}

function Icon({ name }: { name: "scan" | "voice" | "sound" | "download" | "upload" | "plus" | "arrow" }) {
  const paths = {
    scan: <><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><path d="M7 12h10"/></>,
    voice: <><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></>,
    sound: <><path d="M5 10v4h3l4 4V6L8 10H5Z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></>,
    download: <><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 20h14"/></>,
    upload: <><path d="M12 21V9M7 14l5-5 5 5"/><path d="M5 4h14"/></>,
    plus: <path d="M12 5v14M5 12h14"/>,
    arrow: <><path d="M5 12h14M14 7l5 5-5 5"/></>,
  };
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function MarkedText({ text, claims, activeId, onSelect }: {
  text: string;
  claims: Claim[];
  activeId: string;
  onSelect: (id: string) => void;
}) {
  const chunks: Array<{ text: string; claim?: Claim }> = [];
  let cursor = 0;
  [...claims].sort((a, b) => a.start - b.start).forEach((claim) => {
    if (claim.start > cursor) chunks.push({ text: text.slice(cursor, claim.start) });
    chunks.push({ text: text.slice(claim.start, claim.end), claim });
    cursor = claim.end;
  });
  if (cursor < text.length) chunks.push({ text: text.slice(cursor) });

  return <p className="marked-text">{chunks.map((chunk, index) => chunk.claim ? (
    <button
      className={`claim-mark claim-mark--${chunk.claim.status}`}
      data-active={chunk.claim.id === activeId}
      key={chunk.claim.id}
      onClick={() => onSelect(chunk.claim!.id)}
      type="button"
      aria-label={`${statusCopy[chunk.claim.status].label}: ${chunk.text}`}
    >{chunk.text}</button>
  ) : <span key={`text-${index}`}>{chunk.text}</span>)}</p>;
}

function formatSourceDate(publishedAt?: string, retrievedAt?: string) {
  const value = publishedAt ?? retrievedAt;
  if (!value) return { label: "Дата", value: "Не указана" };
  const date = new Date(value);
  const formatted = Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" }).format(date);
  return { label: publishedAt ? "Опубликовано" : "Получено", value: formatted };
}

function evidenceStrength(claim: Claim) {
  if (claim.status === "opinion") return { label: "не применима", value: 0 };
  const value = claim.status === "verified"
    ? claim.sourceAssessment.supportingStrength
    : claim.status === "contradicted"
      ? claim.sourceAssessment.contradictingStrength
      : Math.max(
        claim.sourceAssessment.supportingStrength,
        claim.sourceAssessment.contradictingStrength,
      );
  if (value >= 0.75) return { label: "убедительная", value };
  if (value >= 0.55) return { label: "существенная", value };
  if (value >= 0.3) return { label: "ограниченная", value };
  if (value > 0) return { label: "слабая", value };
  if (claim.sourceAssessment.sourceCount > 0) return { label: "позиция источников не определена", value };
  return { label: "источники не найдены", value };
}

function sourceWord(count: number) {
  const tens = count % 100;
  const units = count % 10;
  if (tens >= 11 && tens <= 14) return "источников";
  if (units === 1) return "источник";
  if (units >= 2 && units <= 4) return "источника";
  return "источников";
}

function SourceProof({ item }: { item: Claim["evidence"][number] }) {
  const link = item.canonicalUrl ?? item.url;
  const sourceDate = formatSourceDate(item.publishedAt, item.retrievedAt);
  return <article className="source-proof">
    <div className="source-proof__badges">
      <span data-origin={item.origin}>{item.origin === "web" ? "Веб" : "Локальная база"}</span>
      <span data-stance={item.stance}>{stanceCopy[item.stance]}</span>
    </div>
    <h4>{item.title}</h4>
    <dl className="source-proof__meta">
      <div><dt>Издатель</dt><dd>{item.publisher || "Не указан"}</dd></div>
      <div><dt>Домен</dt><dd>{item.domain || "Локальный источник"}</dd></div>
      <div><dt>{sourceDate.label}</dt><dd>{sourceDate.value}</dd></div>
      <div><dt>Тип</dt><dd>{sourceTypeCopy[item.sourceType]}</dd></div>
      <div><dt>Качество</dt><dd>{qualityCopy[item.quality.level]}</dd></div>
    </dl>
    <div className="source-proof__quality">
      <span>Почему такая оценка качества</span>
      {item.quality.reasons.length
        ? <ul>{item.quality.reasons.map((reason, index) => <li key={`${item.sourceId}-reason-${index}`}>{reason}</li>)}</ul>
        : <p>Причины не предоставлены.</p>}
    </div>
    <blockquote>«{item.excerpt}»</blockquote>
    <div className="source-proof__footer">
      <span>{item.snippetOnly ? "Использован фрагмент" : "Источник доступен целиком"}</span>
      {link
        ? <a href={link} target="_blank" rel="noreferrer">Открыть источник</a>
        : <span>Ссылка недоступна</span>}
    </div>
  </article>;
}

export function App() {
  const [text, setText] = useState("");
  const [analyzedText, setAnalyzedText] = useState("");
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [activeId, setActiveId] = useState("");
  const [loading, setLoading] = useState(false);
  const [validationError, setValidationError] = useState("");
  const [operationError, setOperationError] = useState("");
  const [listening, setListening] = useState(false);
  const [saved, setSaved] = useState<SavedHallucination[]>(() => {
    try { return JSON.parse(localStorage.getItem("factcheck-hallucinations") || "[]"); }
    catch { return []; }
  });
  const [correction, setCorrection] = useState("");
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestSequenceRef = useRef(0);

  const activeClaim = useMemo(
    () => result?.claims.find((claim) => claim.id === activeId) ?? result?.claims[0] ?? null,
    [activeId, result],
  );

  useEffect(() => {
    localStorage.setItem("factcheck-hallucinations", JSON.stringify(saved));
  }, [saved]);

  useEffect(() => () => {
    requestControllerRef.current?.abort();
    recognitionRef.current?.stop();
  }, []);

  async function analyze() {
    const clean = text.trim();
    if (clean.length < MIN_TEXT_LENGTH) {
      setValidationError("Добавьте хотя бы 20 символов — лучше целый ответ нейросети.");
      return;
    }
    if (clean.length > MAX_TEXT_LENGTH) {
      setValidationError("Текст слишком длинный. Максимум — 20 000 символов.");
      return;
    }

    requestControllerRef.current?.abort();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    const requestId = ++requestSequenceRef.current;
    let shouldFocusResult = false;
    let fallbackReason: NonNullable<AnalysisResult["fallback"]>["reason"] = "network";

    setValidationError("");
    setOperationError("");
    setLoading(true);

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, retrievalMode: "auto", enhanceExplanation: true }),
        signal: controller.signal,
      });

      if (requestId !== requestSequenceRef.current) return;
      if (!response.ok) {
        if (response.status === 400 || response.status === 422) {
          const payload = await response.json().catch(() => null) as { error?: unknown } | null;
          if (requestId === requestSequenceRef.current) {
            setValidationError(
              typeof payload?.error === "string"
                ? payload.error
                : "Проверьте длину и содержимое текста.",
            );
          }
          return;
        }
        fallbackReason = response.status === 408 || response.status === 504 ? "timeout" : "provider_error";
        throw new Error(`Analyze API returned ${response.status}`);
      }

      const parsed = analysisResultSchema.parse(await response.json());
      if (requestId !== requestSequenceRef.current) return;
      setResult(parsed);
      setAnalyzedText(clean);
      setActiveId(parsed.claims[0]?.id ?? "");
      shouldFocusResult = true;
    } catch (caught) {
      if ((caught as { name?: string })?.name === "AbortError" || requestId !== requestSequenceRef.current) return;

      const offline = analyzeOffline(clean);
      const browserResult = analysisResultSchema.parse({
        ...offline,
        fallback: {
          from: "web",
          to: "offline",
          reason: fallbackReason,
          message: "Сервер онлайн-проверки недоступен. Выполнена локальная проверка в браузере без Tavily и DeepSeek.",
        },
        warnings: [
          ...offline.warnings,
          "Express API недоступен — результат рассчитан локально в браузере.",
        ],
      });
      setResult(browserResult);
      setAnalyzedText(clean);
      setActiveId(browserResult.claims[0]?.id ?? "");
      shouldFocusResult = true;
    } finally {
      if (requestId === requestSequenceRef.current) {
        setLoading(false);
        requestControllerRef.current = null;
        if (shouldFocusResult) window.setTimeout(() => resultHeadingRef.current?.focus(), 20);
      }
    }
  }

  function startVoice() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      setOperationError("Голосовой ввод не поддерживается этим браузером. Вставьте текст вручную.");
      return;
    }
    setOperationError("");
    const recognition = new Recognition();
    recognition.lang = "ru-RU";
    recognition.interimResults = false;
    recognition.continuous = true;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results).map((item) => item[0].transcript).join(" ");
      setText((current) => `${current}${current ? " " : ""}${transcript}`.slice(0, MAX_TEXT_LENGTH));
    };
    recognition.onend = () => setListening(false);
    recognition.onerror = () => {
      setListening(false);
      setOperationError("Не удалось распознать речь. Проверьте доступ к микрофону.");
    };
    recognition.start();
    recognitionRef.current = recognition;
    setListening(true);
  }

  function stopVoice() {
    recognitionRef.current?.stop();
    setListening(false);
  }

  function speakResult() {
    if (!result || !("speechSynthesis" in window)) return;
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(
      `${verdictCopy[result.verdict]}. Оценка доверия ${result.score} из ста. ${result.summary}`,
    );
    utterance.lang = "ru-RU";
    speechSynthesis.speak(utterance);
  }

  function saveHallucination() {
    if (!activeClaim || !correction.trim()) return;
    setSaved((items) => [{
      id: crypto.randomUUID(),
      claim: activeClaim.text,
      correction: correction.trim(),
      createdAt: new Date().toISOString(),
    }, ...items]);
    setCorrection("");
  }

  function exportBase() {
    const blob = new Blob([JSON.stringify({ version: 1, items: saved }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "school-hallucinations.json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function importBase(file?: File) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()) as { items?: SavedHallucination[] };
      if (!Array.isArray(data.items)) throw new Error("Invalid format");
      const clean = data.items.filter((item) => item && typeof item.claim === "string" && typeof item.correction === "string");
      setSaved((items) => [...clean, ...items]);
      setOperationError("");
    } catch {
      setOperationError("Не удалось импортировать файл. Нужен JSON, экспортированный этим приложением.");
    }
  }

  const activeStrength = activeClaim ? evidenceStrength(activeClaim) : null;

  return <>
    <a className="skip-link" href="#analyzer">К анализатору</a>
    <header className="site-header container">
      <a className="wordmark" href="#top" aria-label="Фактчек, на главную">
        <span className="wordmark__glyph" aria-hidden="true">Ф</span>
        <span>Фактчек</span>
      </a>
      <nav aria-label="Основная навигация">
        <a href="#method">Как работает</a>
        <a href="#offline">Офлайн</a>
        <a href="#limits">Ограничения</a>
      </nav>
      <span className="mode-label">Tavily + локальная база</span>
    </header>

    <main id="top">
      <section className="hero container" id="analyzer">
        <div className="hero__copy">
          <h1>Проверяй ИИ.<br />Не верь на слово.</h1>
          <p className="lead">Ищет доказательства в вебе и локальной базе, оценивает источники и показывает, что именно требует внимания.</p>
          <div className="hero__note">
            <span className="scan-symbol" aria-hidden="true"><Icon name="scan" /></span>
            <p>Tavily ищет веб-источники, DeepSeek помогает сформулировать объяснение. Если сеть или сервер недоступны, остаётся ограниченная локальная проверка.</p>
          </div>
        </div>

        <div className="workbench">
          <div className="workbench__topline">
            <span>Новый анализ</span>
            <span className="num">{String(text.length).padStart(4, "0")} / 20 000</span>
          </div>
          <label htmlFor="answer">Ответ нейросети</label>
          <textarea
            id="answer"
            value={text}
            maxLength={MAX_TEXT_LENGTH}
            onChange={(event) => { setText(event.target.value); setValidationError(""); }}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                if (!loading) void analyze();
              }
            }}
            aria-describedby="answer-help answer-error"
            aria-invalid={Boolean(validationError)}
            placeholder="Вставьте сюда ответ с датами, именами, числами или цитатами…"
          />
          <div className="field-meta">
            <span id="answer-help">Ctrl + Enter: проверить</span>
            <button className="text-action" type="button" onClick={() => { setText(exampleText); setValidationError(""); }}>Вставить пример</button>
          </div>
          <p className="field-error" id="answer-error" role="alert">{validationError}</p>
          <div className="workbench__actions">
            <button className="primary-button" type="button" onClick={() => void analyze()} disabled={loading} aria-busy={loading}>
              <Icon name="scan" />
              {loading ? "Ищем и сверяем…" : "Проверить ответ"}
            </button>
            <button className="icon-button" type="button" onClick={listening ? stopVoice : startVoice} aria-label={listening ? "Остановить голосовой ввод" : "Начать голосовой ввод"} data-active={listening}>
              <Icon name="voice" />
            </button>
          </div>
          {operationError && <p className="operation-error" role="alert">{operationError}</p>}
          <div className="source-strip" aria-label="Источники и сервисы проверки">
            <span>Tavily · веб-поиск</span>
            <span>DeepSeek · объяснения</span>
            <span className="num">{offlineSourceCount.toString().padStart(2, "0")} локальных источников</span>
          </div>
        </div>
      </section>

      {result && <section className="result-section container" aria-live="polite">
        {result.fallback && <div className="fallback-notice" role="status">
          <strong>Переключились на локальную проверку</strong>
          <p>{result.fallback.message}</p>
        </div>}

        <div className="result-summary">
          <div>
            <h2 ref={resultHeadingRef} tabIndex={-1}>{verdictCopy[result.verdict]}</h2>
            <p>{result.summary}</p>
            <div className="analysis-modes" aria-label="Режимы анализа">
              <span><strong>Поиск</strong>{retrievalModeCopy[result.mode.retrieval]}</span>
              <span><strong>AI explanation</strong>{result.mode.explanation === "ai" ? "DeepSeek" : "Локальное"}</span>
            </div>
          </div>
          <div className="score-block">
            <span className="score-block__value num">{result.score}</span>
            <span>из 100<br />оценка доверия</span>
          </div>
          <button className="sound-button" type="button" onClick={speakResult}><Icon name="sound" /> Озвучить итог</button>
        </div>

        <div className="evidence-map">
          <div className="evidence-map__text">
            <div className="panel-heading"><span>Ответ с разметкой</span><span>{retrievalModeCopy[result.mode.retrieval]}</span></div>
            <MarkedText text={analyzedText} claims={result.claims} activeId={activeClaim?.id ?? ""} onSelect={setActiveId} />
            <div className="legend">
              {(Object.keys(statusCopy) as ClaimStatus[]).map((status) => <span key={status} data-status={status}>{statusCopy[status].label}</span>)}
            </div>
          </div>

          <aside className="claim-detail" aria-label="Объяснение выбранного утверждения">
            {activeClaim && <>
              <div className="claim-detail__status" data-status={activeClaim.status}>
                <span>{statusCopy[activeClaim.status].label}</span>
                <span>{statusCopy[activeClaim.status].short}</span>
              </div>
              <blockquote>{activeClaim.text}</blockquote>
              <div className="evidence-assessment" aria-label="Оценка доказательств">
                <div><span>Сила доказательств</span><strong>{activeStrength?.label}</strong></div>
                <div><span>Охват источников</span><strong>{activeClaim.sourceAssessment.sourceCount} {sourceWord(activeClaim.sourceAssessment.sourceCount)} / {activeClaim.sourceAssessment.independentSourceCount} независимых групп</strong></div>
                <div><span>Лучшее качество</span><strong>{qualityCopy[activeClaim.sourceAssessment.quality]}</strong></div>
              </div>
              <p>{activeClaim.explanation}</p>
              <div className="source-list">
                {activeClaim.evidence.length
                  ? activeClaim.evidence.map((item) => <SourceProof item={item} key={item.sourceId} />)
                  : <p className="no-sources">Для этого утверждения источники не найдены. Отсутствие источника не означает, что утверждение ложно.</p>}
              </div>
              {activeClaim.status !== "verified" && <div className="teach-form">
                <label htmlFor="correction">Добавить исправление в школьную базу</label>
                <textarea id="correction" value={correction} onChange={(event) => setCorrection(event.target.value)} placeholder="Напишите правильный вариант и затем проверьте его у учителя." />
                <button type="button" className="secondary-button" onClick={saveHallucination} disabled={!correction.trim()}><Icon name="plus" /> Запомнить локально</button>
              </div>}
            </>}
          </aside>
        </div>
        {result.warnings.length > 0 && <div className="result-warning" aria-label="Ограничения результата">
          {result.warnings.map((warning, index) => <p key={`warning-${index}`}>{warning}</p>)}
        </div>}
      </section>}

      <section className="method-section container" id="method">
        <div className="section-heading">
          <h2>От текста<br />к доказательству</h2>
          <p>Алгоритм не угадывает «почерк ИИ». Он выделяет проверяемые утверждения, ищет независимые источники и отдельно формулирует объяснение.</p>
        </div>
        <ol className="method-list">
          <li><span className="num">01</span><div><h3>Выделяет утверждения</h3><p>Находит даты, имена, числа, цитаты и другие формулировки, которые можно проверить.</p></div></li>
          <li><span className="num">02</span><div><h3>Ищет и оценивает источники</h3><p>Tavily дополняет локальную базу веб-результатами; учитываются качество, позиция и независимость источников.</p></div></li>
          <li><span className="num">03</span><div><h3>Объясняет вывод</h3><p>DeepSeek делает объяснение понятнее, но доказательства и режим их получения показываются отдельно.</p></div></li>
        </ol>
      </section>

      <section className="offline-section" id="offline">
        <div className="container offline-grid">
          <div className="offline-display">
            <span className="offline-display__signal" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            <strong>OFF<br />LINE</strong>
            <span>Ограниченная база<br />остаётся на устройстве</span>
          </div>
          <div className="offline-copy">
            <h2>Связь пропала.<br />Базовая проверка осталась.</h2>
            <p className="lead">Офлайн-режим сверяет текст только с небольшой локальной базой. Он не заменяет веб-поиск Tavily и AI explanation от DeepSeek, но сохраняет доступ к базовым проверкам при сбое сервера.</p>
            <div className="transfer-actions">
              <button className="secondary-button secondary-button--light" type="button" onClick={exportBase} disabled={!saved.length}><Icon name="download" /> Экспорт базы <span className="num">{saved.length}</span></button>
              <button className="secondary-button secondary-button--light" type="button" onClick={() => fileInputRef.current?.click()}><Icon name="upload" /> Импорт базы</button>
              <input ref={fileInputRef} className="visually-hidden" type="file" accept="application/json" onChange={(event) => { void importBase(event.target.files?.[0]); event.currentTarget.value = ""; }} />
            </div>
            <p className="saved-note">Сохранено на этом устройстве: <span className="num">{saved.length}</span></p>
          </div>
        </div>
      </section>

      <section className="limits-section container" id="limits">
        <div className="section-heading">
          <h2>Сомнение.<br />Не обвинение.</h2>
        </div>
        <div className="limits-list">
          <article><span>А</span><h3>Нет источника ≠ ложь</h3><p>Неизвестный факт нужно проверить отдельно, а не автоматически отклонять.</p></article>
          <article><span>Б</span><h3>Количество ≠ независимость</h3><p>Несколько страниц могут повторять один материал, поэтому результат показывает и число независимых групп.</p></article>
          <article><span>В</span><h3>Решение принимает человек</h3><p>Сила доказательств помогает расставить приоритеты, но не заменяет учителя или эксперта.</p></article>
        </div>
      </section>
    </main>

    <footer className="site-footer">
      <div className="container footer-grid">
        <div><span className="wordmark__glyph" aria-hidden="true">Ф</span><strong>Фактчек</strong></div>
        <p>Гибридная проверка: локальная база, Tavily и объяснения DeepSeek.</p>
        <p>Оценка доказательств,<br />а не окончательный приговор.</p>
        <a href="#top">Вернуться к проверке <Icon name="arrow" /></a>
      </div>
    </footer>
  </>;
}
