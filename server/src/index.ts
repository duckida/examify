import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { google } from '@ai-sdk/google';
import { generateText } from 'ai';
import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { pdf } from 'pdf-to-img';

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '50mb' }));

app.get('/api/fetch-pdf', async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== 'string') {
      res.status(400).json({ error: 'URL parameter required' });
      return;
    }
    const response = await fetch(url);
    if (!response.ok) {
      res.status(502).json({ error: `Failed to fetch PDF: ${response.statusText}` });
      return;
    }
    const buffer = await response.arrayBuffer();
    res.set('Content-Type', 'application/pdf');
    res.send(Buffer.from(buffer));
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to fetch PDF' });
  }
});

app.post('/api/render-page', async (req, res) => {
  try {
    const { pdfData, pageNumber } = req.body;
    if (!pdfData) {
      res.status(400).json({ error: 'No PDF data provided' });
      return;
    }

    const dataUrl = `data:application/pdf;base64,${pdfData}`;
    const renderPromise = (async () => {
      const doc = await pdf(dataUrl, { scale: 2 });
      const pageBuffer = await doc.getPage(pageNumber || 1);
      doc.destroy();
      return pageBuffer;
    })();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Page render timed out')), 30000),
    );

    const pageBuffer = await Promise.race([renderPromise, timeoutPromise]);
    const base64 = pageBuffer.toString('base64');
    res.json({ image: base64 });
  } catch (error: any) {
    console.error('Page render error:', error);
    res.status(500).json({ error: error.message || 'Failed to render page' });
  }
});


const HACKCLUB_MODEL = 'deepseek/deepseek-v4.1-flash';
const HACKCLUB_PARSING_MODEL = 'google/gemini-3.5-flash-lite';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const BYLD_BASE_URL = process.env.BYLD_BASE_URL || 'https://byld.cc/v1';
const BYLD_MODEL = process.env.BYLD_MODEL || 'deepseek-v4.1';
const MAX_RETRIES = 3;
const MAX_PARSE_PAGES = 50;

function pickOption<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}
const BYLD_REASONING_EFFORT = pickOption(
  process.env.BYLD_REASONING_EFFORT,
  ['xhigh', 'high', 'medium', 'low', 'minimal', 'none'] as const,
  'low',
);
const GEMINI_THINKING_LEVEL = pickOption(
  process.env.GEMINI_THINKING_LEVEL,
  ['minimal', 'low', 'medium', 'high'] as const,
  'low',
);

type Kind = 'mark' | 'parse';
type Model = Parameters<typeof generateText>[0]['model'];

// Per-attempt AI timeouts. Requests no longer pass through the proxy's ~30s
// limit (they run as polled jobs), so these can be generous. Gemini is the
// primary free provider, so it gets a shorter leash before Byld takes over.
const TIMEOUTS_MS: Record<'gemini' | 'byld' | 'hackclub', Record<Kind, number>> = {
  gemini: { parse: 120_000, mark: 90_000 },
  byld: { parse: 240_000, mark: 180_000 },
  hackclub: { parse: 240_000, mark: 180_000 },
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface Provider {
  name: 'gemini' | 'byld' | 'hackclub';
  model: Model;
  pdfAsFile: boolean;
  shrinkImages: boolean;
  providerOptions: (kind: Kind, enableReasoning?: boolean) => Record<string, any> | undefined;
}

function buildProviders(opts: {
  aiProvider?: string;
  hackClubApiKey?: string;
  modelName?: string;
  kind: Kind;
}): Provider[] {
  const { aiProvider, hackClubApiKey, modelName, kind } = opts;

  if (aiProvider === 'hackclub') {
    if (!hackClubApiKey) throw new HttpError(400, 'Hack Club AI API key required.');
    const hackclub = createOpenRouter({ apiKey: hackClubApiKey, baseUrl: 'https://ai.hackclub.com/proxy/v1' });
    const defaultModel = kind === 'parse' ? HACKCLUB_PARSING_MODEL : HACKCLUB_MODEL;
    return [{
      name: 'hackclub',
      model: hackclub(modelName || process.env.LLM_MODEL || defaultModel),
      pdfAsFile: true,
      shrinkImages: false,
      providerOptions: (k, enableReasoning) =>
        k === 'mark'
          ? { openrouter: { reasoning: { enabled: enableReasoning !== false, effort: 'medium' } } }
          : undefined,
    }];
  }

  const providers: Provider[] = [];
  if (process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    providers.push({
      name: 'gemini',
      model: google(GEMINI_MODEL),
      pdfAsFile: true,
      shrinkImages: false,
      providerOptions: (k, enableReasoning) =>
        k === 'mark'
          ? { google: { thinkingConfig: { thinkingLevel: enableReasoning === false ? 'minimal' : GEMINI_THINKING_LEVEL } } }
          : undefined,
    });
  }
  if (process.env.BYLD_API_KEY) {
    const byld = createOpenRouter({ apiKey: process.env.BYLD_API_KEY, baseUrl: BYLD_BASE_URL });
    providers.push({
      name: 'byld',
      model: byld(process.env.LLM_MODEL || BYLD_MODEL),
      pdfAsFile: false,
      shrinkImages: true,
      providerOptions: (k, enableReasoning) => ({
        openrouter: {
          reasoning: { enabled: k === 'mark' ? enableReasoning !== false : true, effort: BYLD_REASONING_EFFORT },
        },
      }),
    });
  }
  if (providers.length === 0) {
    throw new HttpError(500, 'No AI API key configured on the server. Select "Free endpoint" or provide a Hack Club AI API key.');
  }
  return providers;
}

async function toDataUrl(pngBase64: string, shrink: { maxWidth: number; quality: number } | null): Promise<string> {
  if (shrink) {
    try {
      const jpeg = await sharp(Buffer.from(pngBase64, 'base64'))
        .resize({ width: shrink.maxWidth, withoutEnlargement: true })
        .jpeg({ quality: shrink.quality })
        .toBuffer();
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    } catch (error) {
      console.warn('Image shrink failed, sending original:', error);
    }
  }
  return `data:image/png;base64,${pngBase64}`;
}

const MARK_IMAGE_SHRINK = { maxWidth: 1400, quality: 78 };
const PARSE_PAGE_SHRINK = { maxWidth: 1000, quality: 70 };

async function renderPdfPagesToImages(pdfBase64: string): Promise<string[]> {
  const doc = await pdf(`data:application/pdf;base64,${pdfBase64}`, { scale: 1.5 });
  try {
    const pageCount = Math.min(doc.length, MAX_PARSE_PAGES);
    if (doc.length > MAX_PARSE_PAGES) {
      console.warn(`Mark scheme has ${doc.length} pages; parsing the first ${MAX_PARSE_PAGES}.`);
    }
    const images: string[] = [];
    for (let page = 1; page <= pageCount; page++) {
      const buffer = await doc.getPage(page);
      images.push(await toDataUrl(buffer.toString('base64'), PARSE_PAGE_SHRINK));
    }
    return images;
  } finally {
    await doc.destroy();
  }
}

// Transient failures (502/503/504, rate limits, dropped connections) are worth
// retrying; client errors (bad API key, unknown model) are not.
function isRetryableError(error: any): boolean {
  if (error?.name === 'AbortError') return false;
  const status = error?.statusCode;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  return true; // network-level failure (connection reset, fetch failed, ...)
}

function describeError(error: any): string {
  const status = typeof error?.statusCode === 'number' ? ` [HTTP ${error.statusCode}]` : '';
  return `${error?.message || String(error)}${status}`;
}

// Pull the upstream's own error detail out of the response body, if present.
function upstreamDetail(error: any): string | undefined {
  const raw = error?.responseBody;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    const detail = parsed?.error?.message ?? parsed?.error;
    if (typeof detail === 'string' && detail && detail !== error.message) return detail;
  } catch { /* not JSON */ }
  return undefined;
}

async function generateTextWithRetry(params: Parameters<typeof generateText>[0], retries = MAX_RETRIES): Promise<Awaited<ReturnType<typeof generateText>>> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await generateText(params);
    } catch (error: any) {
      lastError = error;
      if (!isRetryableError(error)) throw error;
      console.error(`LLM call failed (attempt ${attempt + 1}/${retries}):`, describeError(error));
      if (attempt < retries - 1) {
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

async function generateJsonWithRetry<T>(
  params: Parameters<typeof generateText>[0],
  parse: (text: string) => T | null,
  retries = MAX_RETRIES,
): Promise<T> {
  let lastText = '';
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const result = await generateTextWithRetry(params, retries);
      const text = result.text.trim();
      const parsed = parse(text);
      if (parsed !== null) return parsed;
      lastText = text;
      console.error(`LLM response did not contain valid JSON (attempt ${attempt + 1}/${retries})`);
    } catch (error: any) {
      lastError = error;
      if (!isRetryableError(error)) throw error;
    }
    if (attempt < retries - 1) {
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  const err: any = lastError || new Error('LLM response did not contain valid JSON after retries');
  err.raw = lastText;
  throw err;
}

function extractJson(text: string): any | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// Try each provider in order, each with its own timeout. The last provider's
// error is the one surfaced. Retries are trimmed for providers that have a
// fallback behind them so a struggling primary doesn't burn the whole budget.
async function runWithFallback<T>(
  providers: Provider[],
  kind: Kind,
  attempt: (provider: Provider, signal: AbortSignal, retries: number) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const hasFallback = i < providers.length - 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUTS_MS[provider.name][kind]);
    try {
      return await attempt(provider, controller.signal, hasFallback ? 2 : MAX_RETRIES);
    } catch (error) {
      lastError = error;
      console.error(
        `[${kind}] ${provider.name} failed${hasFallback ? `, falling back to ${providers[i + 1].name}` : ''}:`,
        describeError(error),
      );
      if (!hasFallback) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

type Executor = () => Promise<any>;

function prepareParse(body: any): Executor {
  const { markSchemePdf, aiProvider, hackClubApiKey, model } = body ?? {};
  if (typeof markSchemePdf !== 'string' || markSchemePdf.length < 100) {
    throw new HttpError(400, 'Invalid mark scheme data');
  }
  const providers = buildProviders({ aiProvider, hackClubApiKey, modelName: model, kind: 'parse' });

  return async () => {
    let pageImages: Promise<string[]> | undefined;
    const result = await runWithFallback(providers, 'parse', async (provider, signal, retries) => {
      let pdfContent: any[];
      if (provider.pdfAsFile) {
        pdfContent = [{ type: 'file' as const, data: Buffer.from(markSchemePdf, 'base64'), mediaType: 'application/pdf' }];
      } else {
        pageImages ??= renderPdfPagesToImages(markSchemePdf);
        pdfContent = (await pageImages).map((image) => ({ type: 'image' as const, image }));
      }
      return generateTextWithRetry({
        model: provider.model,
        messages: [
          {
            role: 'system' as const,
            content: 'You are a PDF text extraction assistant. Extract ALL text from the provided PDF document. Return only the raw extracted text without any commentary, formatting, or JSON wrapper. Preserve the original content as faithfully as possible.',
          },
          {
            role: 'user',
            content: [
              ...pdfContent,
              { type: 'text' as const, text: provider.pdfAsFile ? 'Extract all text from this mark scheme PDF.' : 'Extract all text from these mark scheme page images, in order.' },
            ],
          },
        ],
        maxOutputTokens: 16000,
        abortSignal: signal,
        providerOptions: provider.providerOptions('parse'),
      }, retries);
    });
    return { text: result.text.trim() };
  };
}

const MARK_SYSTEM_PROMPT = `You are an expert examiner marking student answers against official mark schemes.
The student wrote their answers in text boxes overlaid on the exam paper page. The text from those text boxes is provided below. Treat this text as the student's official answer.
The page image also shows these text boxes rendered visually. Use both the text and the image to assess the answer.
The mark scheme text is provided directly. Use it to assess the student's answer against each criterion.
Return JSON only. Use markdown for formatting in the text fields.
- score (number): marks awarded
- totalMarks (number): total marks available
- feedback (string): detailed feedback using markdown. Use bullet lists (-) and bold (**) to highlight what the student got right and what they missed, referencing specific mark scheme criteria. Keep it scannable.
- breakdown: array of { criterion: string, awarded: boolean, marks: number }
- howToGainMarks (string): markdown-formatted guidance. Use bullet lists (-) with bold (**) for emphasis. For each mark not awarded, state the mark scheme point/definition needed and what the student should add or change to earn it. Be specific and actionable. If the student got full marks, set this to an empty string.`;

function prepareMark(body: any): Executor {
  const { image, pageText, textBoxesText, parsedMarkSchemeText, questionContext, aiProvider, hackClubApiKey, markingModel, enableReasoning } = body ?? {};
  if (typeof image !== 'string' || image.length < 100) {
    throw new HttpError(400, 'Invalid image data');
  }
  const providers = buildProviders({ aiProvider, hackClubApiKey, modelName: markingModel, kind: 'mark' });

  return async () => {
    const imageUrls = new Map<boolean, Promise<string>>();
    const imageFor = (shrink: boolean) => {
      if (!imageUrls.has(shrink)) imageUrls.set(shrink, toDataUrl(image, shrink ? MARK_IMAGE_SHRINK : null));
      return imageUrls.get(shrink)!;
    };

    return runWithFallback(providers, 'mark', async (provider, signal, retries) => {
      const userContent: any[] = [];
      if (questionContext) {
        userContent.push({ type: 'text' as const, text: `Question context: ${questionContext}` });
      }
      if (pageText) {
        userContent.push({ type: 'text' as const, text: `Exam paper text (extracted from PDF):\n${pageText}` });
      }
      if (textBoxesText) {
        userContent.push({ type: 'text' as const, text: `Student's answer (typed in text boxes overlaid on the page):\n${textBoxesText}` });
      }
      userContent.push(
        { type: 'text' as const, text: 'Here is the student\'s answer page as an image (including any annotations):' },
        { type: 'image' as const, image: await imageFor(provider.shrinkImages) },
      );
      if (parsedMarkSchemeText) {
        userContent.push({ type: 'text' as const, text: `Mark scheme:\n${parsedMarkSchemeText}` });
      }

      return generateJsonWithRetry({
        model: provider.model,
        messages: [
          { role: 'system' as const, content: MARK_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        maxOutputTokens: 2000,
        abortSignal: signal,
        providerOptions: provider.providerOptions('mark', enableReasoning),
      }, extractJson, retries);
    });
  };
}

interface ErrorResponse {
  status: number;
  body: { error: string; statusCode?: number; raw?: string };
}

function formatError(error: any, kind: Kind): ErrorResponse {
  if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
  const statusCode = typeof error?.statusCode === 'number' ? error.statusCode : undefined;

  if (kind === 'mark') {
    console.error('Marking error:', error);
    if (error.raw) {
      return { status: 500, body: { error: 'LLM response did not contain valid JSON after retries', raw: error.raw } };
    }
    const message = error.name === 'AbortError' ? 'AI marking timed out' : (error.message || 'Failed to mark');
    return { status: 500, body: { error: message } };
  }

  console.error(`Mark scheme parsing error${statusCode ? ` (HTTP ${statusCode})` : ''}:`, error);
  if (error.name === 'AbortError') {
    return { status: 500, body: { error: 'Mark scheme parsing timed out' } };
  }
  let message: string;
  if (statusCode === 429) {
    message = 'AI service rate limit reached (429). Wait a moment, then try again.';
  } else if (statusCode && statusCode >= 500) {
    message = `The AI service returned HTTP ${statusCode} (${error.message || 'error'}). This is usually temporary — please try again.`;
  } else {
    const detail = upstreamDetail(error);
    message = detail
      ? `AI service rejected the request${statusCode ? ` (HTTP ${statusCode})` : ''}: ${detail}`
      : (error.message || 'Failed to parse mark scheme');
  }
  return { status: 500, body: { error: message, statusCode } };
}

const prepare: Record<Kind, (body: any) => Executor> = { mark: prepareMark, parse: prepareParse };

// Synchronous endpoints, kept for direct API use. The app itself uses /api/jobs
// so no request stays open long enough to hit the reverse proxy's timeout.
function syncRoute(kind: Kind): express.RequestHandler {
  return async (req, res) => {
    try {
      res.json(await prepare[kind](req.body)());
    } catch (error: any) {
      const { status, body } = formatError(error, kind);
      res.status(status).json(body);
    }
  };
}
app.post('/api/parse-mark-scheme', syncRoute('parse'));
app.post('/api/mark', syncRoute('mark'));

interface Job {
  status: 'running' | 'done' | 'error';
  createdAt: number;
  result?: unknown;
  failure?: ErrorResponse;
}
const jobs = new Map<string, Job>();
const JOB_TTL_MS = 15 * 60 * 1000;
const MAX_JOBS = 500;

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.createdAt < cutoff) jobs.delete(id);
  }
}, 60_000).unref();

app.post('/api/jobs/:kind', (req, res) => {
  const kind = req.params.kind as Kind;
  if (kind !== 'mark' && kind !== 'parse') {
    res.status(404).json({ error: 'Unknown job type' });
    return;
  }
  if (jobs.size >= MAX_JOBS) {
    res.status(503).json({ error: 'Server is busy, please try again shortly.' });
    return;
  }

  let execute: Executor;
  try {
    execute = prepare[kind](req.body);
  } catch (error: any) {
    const { status, body } = formatError(error, kind);
    res.status(status).json(body);
    return;
  }

  const id = randomUUID();
  const job: Job = { status: 'running', createdAt: Date.now() };
  jobs.set(id, job);
  execute().then(
    (result) => {
      job.status = 'done';
      job.result = result;
    },
    (error) => {
      job.status = 'error';
      job.failure = formatError(error, kind);
    },
  );
  res.status(202).json({ jobId: id });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Job not found or expired. Please try again.' });
    return;
  }
  if (job.status === 'running') {
    res.json({ status: 'running' });
  } else if (job.status === 'done') {
    res.json({ status: 'done', result: job.result });
  } else {
    res.json({ status: 'error', ...job.failure!.body });
  }
});

const clientDist = path.join(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const server = app.listen(PORT, () => {
  console.log(`Examify server running on http://localhost:${PORT}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGQUIT', () => server.close(() => process.exit(0)));
