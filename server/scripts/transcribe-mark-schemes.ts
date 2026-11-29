import 'dotenv/config';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';
import sharp from 'sharp';
import { pdf } from 'pdf-to-img';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { generateText } from 'ai';
import { FEATURED_PAPERS } from '../../client/src/data/featuredPapers';

/**
 * Pre-transcribes the mark schemes for every Featured Paper and stores the
 * result under server/data/mark-schemes/<paper-id>.json. The app serves these
 * files via /api/mark-schemes/:id so a featured paper never has to be parsed
 * by the AI again.
 *
 * The text comes from the PDF's own embedded text layer (pdftotext -layout),
 * which is the exact published text. Pass --ai to use the Kilo vision model
 * instead (only needed for scanned PDFs without a text layer).
 *
 * Usage (from server/):
 *   npx tsx scripts/transcribe-mark-schemes.ts [--force] [--only=id1,id2] [--ai]
 *   npx tsx scripts/transcribe-mark-schemes.ts --validate-only
 *   npx tsx scripts/transcribe-mark-schemes.ts --verify-only
 */

const KILO_BASE_URL = 'https://api.kilo.ai/api/gateway';
const MODEL = process.env.KILO_MODEL || 'particle-ai/particle-1:free';
const OUT_DIR = path.resolve(__dirname, '../data/mark-schemes');
const PAGE_SCALE = 2.5;
const PAGE_MAX_WIDTH = 1600;
const PAGE_QUALITY = 90;
const MAX_ATTEMPTS = 4;
const MAX_AI_ATTEMPTS = Math.max(MAX_ATTEMPTS, Number(process.env.TRANSCRIBE_MAX_ATTEMPTS || 12));
const CONCURRENCY = Math.max(1, Number(process.env.TRANSCRIBE_CONCURRENCY || 3));
const BATCH_SIZE = Math.max(1, Number(process.env.TRANSCRIBE_BATCH_SIZE || 1));

const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const VALIDATE_ONLY = args.includes('--validate-only');
const VERIFY_ONLY = args.includes('--verify-only');
const AI = args.includes('--ai');
const ONLY = (args.find((a) => a.startsWith('--only='))?.slice('--only='.length) || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

interface Verification {
  nativeWordCount: number;
  missingWordCount: number;
  recall: number;
}

interface StoredMarkScheme {
  id: string;
  subject: string;
  examBoard: string;
  year: number;
  paper: string;
  sourceUrl: string;
  provider: 'kilo' | 'pdftotext';
  model: string;
  transcribedAt: string;
  pageCount: number;
  charCount: number;
  pages: { page: number; chars: number }[];
  verification: Verification | null;
  text: string;
}

const MIN_NATIVE_RECALL = 0.85;

const REFUSAL_PATTERNS = [
  /\bas an ai\b/i,
  /\bi (?:can(?:no|')t|am unable to)\b/i,
  /\bi'?m sorry\b/i,
  /\bunable to (?:transcribe|read|extract)\b/i,
];

function cleanPageText(raw: string, pageNumber: number): string {
  let text = raw.replace(/\r/g, '').trim();
  // Strip an accidental Markdown fence wrapper.
  const fence = text.match(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) text = fence[1];

  const lines = text.split('\n');
  const kept = lines.filter((line) => {
    const t = line.trim();
    if (!t) return true;
    if (/^pmt$/i.test(t)) return false;
    if (/^mark scheme\s*[–-]\s*/i.test(t)) return false;
    if (t === String(pageNumber)) return false;
    return true;
  });

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function isRefusal(text: string): boolean {
  return REFUSAL_PATTERNS.some((re) => re.test(text));
}

function nativeText(pdfBuffer: Buffer): string {
  try {
    return execFileSync('pdftotext', ['-layout', '-', '-'], {
      input: pdfBuffer,
      maxBuffer: 100 * 1024 * 1024,
      encoding: 'utf8',
    });
  } catch (error) {
    console.warn('  pdftotext failed; skipping native-text verification:', (error as Error).message);
    return '';
  }
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 2);
}

/** Extracts and cleans the PDF's own text layer, page by page. */
function nativePageTexts(pdfBuffer: Buffer): string[] {
  const raw = nativeText(pdfBuffer);
  if (!raw.trim()) return [];
  const pages = raw.split('\f');
  // pdftotext terminates every page with a form feed, leaving a trailing blank.
  if (pages.length > 0 && !pages[pages.length - 1].trim()) pages.pop();
  return pages.map((page, index) => cleanPageText(page, index + 1));
}

/** Builds the stored record from the PDF's embedded text layer. */
async function transcribeFromPdfText(
  paper: (typeof FEATURED_PAPERS)[number],
): Promise<StoredMarkScheme> {
  console.log(`\n=== ${paper.id} — ${paper.examBoard} ${paper.subject} ${paper.year} ${paper.paper} (PDF text) ===`);
  console.log('  fetching PDF...');
  const pdfBuffer = await fetchPdf(paper.markSchemeUrl);

  const pages = nativePageTexts(pdfBuffer);
  if (pages.length === 0) {
    throw new Error('PDF has no text layer (scanned?); rerun with --ai');
  }

  const text = pages.join('\n\n').trim();
  const verification = computeVerification(pdfBuffer, text);
  const record: StoredMarkScheme = {
    id: paper.id,
    subject: paper.subject,
    examBoard: paper.examBoard,
    year: paper.year,
    paper: paper.paper,
    sourceUrl: paper.markSchemeUrl,
    provider: 'pdftotext',
    model: 'pdftotext -layout',
    transcribedAt: new Date().toISOString(),
    pageCount: pages.length,
    charCount: text.length,
    pages: pages.map((page, index) => ({ page: index + 1, chars: page.length })),
    verification,
    text,
  };

  const problems = validate(record);
  if (problems.length > 0) {
    throw new Error(`validation failed: ${problems.join('; ')}`);
  }

  await saveRecord(record);
  console.log(
    `  saved ${path.join(OUT_DIR, `${paper.id}.json`)} (${record.charCount} chars, ${record.pageCount} pages)`,
  );
  return record;
}

function computeVerification(pdfBuffer: Buffer, transcription: string): Verification | null {
  const native = nativeText(pdfBuffer);
  const nativeWords = [...new Set(words(native))];
  if (nativeWords.length < 100) return null; // scanned PDF: no usable text layer
  const transcribed = new Set(words(transcription));
  const missing = nativeWords.filter((word) => !transcribed.has(word));
  return {
    nativeWordCount: nativeWords.length,
    missingWordCount: missing.length,
    recall: 1 - missing.length / nativeWords.length,
  };
}

function pageRecall(native: string, transcription: string): number {
  const nativeWords = [...new Set(words(native))];
  if (nativeWords.length === 0) return 1;
  const transcribed = new Set(words(transcription));
  return 1 - nativeWords.filter((word) => !transcribed.has(word)).length / nativeWords.length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Space out AI requests so a free-tier quota (e.g. 200 requests/hour) is not
// exhausted in a burst. Set TRANSCRIBE_MIN_INTERVAL_MS=20000 for ~180/hour.
const MIN_REQUEST_INTERVAL_MS = Math.max(0, Number(process.env.TRANSCRIBE_MIN_INTERVAL_MS || 0));
let nextRequestAt = 0;

async function throttle(): Promise<void> {
  if (MIN_REQUEST_INTERVAL_MS === 0) return;
  const now = Date.now();
  const wait = Math.max(0, nextRequestAt - now);
  nextRequestAt = Math.max(now, nextRequestAt) + MIN_REQUEST_INTERVAL_MS;
  if (wait > 0) await sleep(wait);
}

function isRetryable(error: any): boolean {
  if (error?.name === 'AbortError') return true;
  const status = error?.statusCode;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  return true;
}

async function fetchPdf(url: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const type = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (!type.includes('pdf') && buf.subarray(0, 5).toString() !== '%PDF-') {
        throw new Error(`Unexpected content type: ${type || 'unknown'}`);
      }
      if (buf.length < 10_000) throw new Error(`PDF too small (${buf.length} bytes)`);
      return buf;
    } catch (error) {
      lastError = error;
      console.error(`  fetch attempt ${attempt}/${MAX_ATTEMPTS} failed:`, (error as Error).message);
      if (attempt < MAX_ATTEMPTS) await sleep(2000 * attempt);
    }
  }
  throw lastError;
}

function buildKilo() {
  if (!process.env.KILO_API_KEY) {
    throw new Error('KILO_API_KEY is not set (check server/.env)');
  }
  return createOpenRouter({ apiKey: process.env.KILO_API_KEY, baseUrl: KILO_BASE_URL });
}

type Kilo = ReturnType<typeof buildKilo>;

const TRANSCRIBE_SYSTEM_PROMPT =
  'You are a precise OCR and document transcription engine for exam mark schemes. ' +
  'Transcribe ALL visible text from each page image exactly. Preserve question numbers and part numbers, ' +
  'mark allocations, bullet points, and table structure (use Markdown tables when a table is present). ' +
  'Do not summarise, paraphrase, explain, or omit content. ' +
  "Do not include page headers, footers, watermarks such as 'PMT', or the page number. " +
  'Return only the transcribed text.';

async function callTranscriptionModel(
  kilo: Kilo,
  content: any[],
  maxOutputTokens: number,
  label: string,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_AI_ATTEMPTS; attempt++) {
    try {
      await throttle();
      const res = await generateText({
        model: kilo(MODEL),
        temperature: 0,
        maxOutputTokens,
        system: TRANSCRIBE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content }],
      });
      return res.text;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) break;
      const status = (error as any)?.statusCode;
      console.error(
        `  ${label} attempt ${attempt}/${MAX_AI_ATTEMPTS} failed${status ? ` [HTTP ${status}]` : ''}:`,
        (error as Error).message,
      );
      if (attempt < MAX_AI_ATTEMPTS) {
        await sleep(status === 429 ? Math.min(300_000, 30_000 * attempt) : 2_000 * attempt);
      }
    }
  }
  throw lastError;
}

function pageInstruction(context: { subject: string; paper: string; year: number; page: number; total: number }): string {
  return `Transcribe every word of this AQA GCSE ${context.subject} mark scheme page (${context.paper}, June ${context.year}; page ${context.page} of ${context.total}). Preserve the table rows and columns.`;
}

async function transcribePage(
  kilo: Kilo,
  image: Buffer,
  context: { subject: string; paper: string; year: number; page: number; total: number },
): Promise<string> {
  const dataUrl = `data:image/jpeg;base64,${image.toString('base64')}`;
  const raw = await callTranscriptionModel(
    kilo,
    [
      { type: 'image', image: dataUrl },
      { type: 'text', text: pageInstruction(context) },
    ],
    8000,
    `page ${context.page}`,
  );
  const text = cleanPageText(raw, context.page);
  if (!text) throw new Error(`page ${context.page}: empty transcription`);
  if (isRefusal(text)) throw new Error(`page ${context.page}: model refused to transcribe`);
  return text;
}

async function transcribePageBatch(
  kilo: Kilo,
  images: Buffer[],
  context: { subject: string; paper: string; year: number; page: number; total: number },
): Promise<Map<number, string>> {
  const first = context.page;
  const last = context.page + images.length - 1;
  const marker = (n: number) => `===== PAGE ${n} =====`;
  const content: any[] = images.map((image) => ({
    type: 'image',
    image: `data:image/jpeg;base64,${image.toString('base64')}`,
  }));
  content.push({
    type: 'text',
    text:
      `Transcribe each of the following ${images.length} AQA GCSE ${context.subject} mark scheme pages in order ` +
      `(${context.paper}, June ${context.year}; pages ${first}-${last}). ` +
      `For each page, output a line exactly "${marker(first)}" (with that page's number) followed by the complete transcription of that page. ` +
      'Do not skip, merge, or summarise any page. Preserve the table rows and columns.',
  });

  const raw = await callTranscriptionModel(kilo, content, 16000, `pages ${first}-${last}`);
  const result = new Map<number, string>();
  const re = /^=====\s*PAGE\s+(\d+)\s*=====\s*$/gim;
  const matches = [...raw.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const pageNumber = Number(matches[i][1]);
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? raw.length) : raw.length;
    result.set(pageNumber, raw.slice(start, end).trim());
  }
  return result;
}

async function pool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors = new Array<unknown>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        errors[index] = error;
      }
    }
  });
  await Promise.all(runners);
  const firstError = errors.find((error) => error !== undefined);
  if (firstError !== undefined) throw firstError;
  return results;
}

function validate(record: StoredMarkScheme): string[] {
  const problems: string[] = [];
  if (!record.text || record.text.trim().length < 1500) {
    problems.push(`text too short (${record.text?.length ?? 0} chars)`);
  }
  if (record.charCount !== record.text.length) {
    problems.push('charCount does not match text length');
  }
  if (!record.pageCount || record.pageCount < 1) {
    problems.push('missing page count');
  }
  if (record.pages.length !== record.pageCount) {
    problems.push(`pages array length ${record.pages.length} != pageCount ${record.pageCount}`);
  }
  const emptyPages = record.pages.filter((p) => p.chars === 0);
  if (emptyPages.length > Math.max(1, Math.floor(record.pageCount * 0.1))) {
    problems.push(`${emptyPages.length} empty pages`);
  }
  if (!/\bquestion\b/i.test(record.text)) {
    problems.push('no "Question" headings found');
  }
  if (!/\b(?:mark|marks)\b/i.test(record.text)) {
    problems.push('no mark allocations found');
  }
  if (!/\b(?:0?[1-9]\.[1-9]\d?)\b/.test(record.text)) {
    problems.push('no question part numbers (e.g. 01.1) found');
  }
  if (isRefusal(record.text)) {
    problems.push('contains a refusal message');
  }
  if (!('verification' in record)) {
    problems.push('missing native-text verification (run --verify-only)');
  } else if (record.verification && record.verification.recall < MIN_NATIVE_RECALL) {
    problems.push(
      `native-text recall ${(record.verification.recall * 100).toFixed(1)}% is below ${MIN_NATIVE_RECALL * 100}%`,
    );
  }
  const lower = record.text.toLowerCase();
  const subject = record.subject.toLowerCase();
  if (!lower.includes(subject.slice(0, 4)) && !lower.includes(record.examBoard.toLowerCase())) {
    problems.push('does not mention the subject or exam board');
  }
  return problems;
}

async function loadExisting(id: string): Promise<StoredMarkScheme | null> {
  try {
    return JSON.parse(await fsp.readFile(path.join(OUT_DIR, `${id}.json`), 'utf8')) as StoredMarkScheme;
  } catch {
    return null;
  }
}

async function saveRecord(record: StoredMarkScheme): Promise<void> {
  await fsp.mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${record.id}.json`);
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(record, null, 2) + '\n');
  await fsp.rename(tmp, file);
}

async function transcribePaper(kilo: Kilo, paper: (typeof FEATURED_PAPERS)[number]): Promise<StoredMarkScheme> {
  console.log(`\n=== ${paper.id} — ${paper.examBoard} ${paper.subject} ${paper.year} ${paper.paper} ===`);
  console.log('  fetching PDF...');
  const pdfBuffer = await fetchPdf(paper.markSchemeUrl);

  console.log('  rendering pages...');
  const doc = await pdf(`data:application/pdf;base64,${pdfBuffer.toString('base64')}`, { scale: PAGE_SCALE });
  const pageImages: Buffer[] = [];
  const pageCount = doc.length;
  try {
    for (let page = 1; page <= pageCount; page++) {
      const png = await doc.getPage(page);
      pageImages.push(
        await sharp(png).resize({ width: PAGE_MAX_WIDTH, withoutEnlargement: true }).jpeg({ quality: PAGE_QUALITY }).toBuffer(),
      );
    }
  } finally {
    await doc.destroy();
  }

  const nativePages = nativePageTexts(pdfBuffer);
  console.log(
    `  transcribing ${pageCount} pages (model: ${MODEL}, batch: ${BATCH_SIZE}, concurrency: ${CONCURRENCY})...`,
  );
  const started = Date.now();
  let done = 0;
  const results = new Array<{ page: number; chars: number; text: string }>(pageCount);
  const batches: { page: number; images: Buffer[] }[] = [];
  for (let index = 0; index < pageImages.length; index += BATCH_SIZE) {
    batches.push({ page: index + 1, images: pageImages.slice(index, index + BATCH_SIZE) });
  }

  await pool(batches, CONCURRENCY, async (batch) => {
    const context = {
      subject: paper.subject,
      paper: paper.paper,
      year: paper.year,
      page: batch.page,
      total: pageCount,
    };
    const batchTexts =
      batch.images.length === 1
        ? new Map([[batch.page, await transcribePage(kilo, batch.images[0], context)]])
        : await transcribePageBatch(kilo, batch.images, context);

    for (let offset = 0; offset < batch.images.length; offset++) {
      const pageNumber = batch.page + offset;
      let text = batchTexts.get(pageNumber);
      const nativePage = nativePages[pageNumber - 1] || '';
      const nativeWordCount = words(nativePage).length;
      if (!text) {
        console.warn(`  page ${pageNumber}: batch result missing, retrying individually`);
        text = await transcribePage(kilo, batch.images[offset], { ...context, page: pageNumber });
      } else if (nativeWordCount >= 20 && pageRecall(nativePage, text) < 0.7) {
        console.warn(`  page ${pageNumber}: batch result incomplete, retrying individually`);
        text = await transcribePage(kilo, batch.images[offset], { ...context, page: pageNumber });
      }
      const clean = cleanPageText(text, pageNumber);
      results[pageNumber - 1] = { page: pageNumber, chars: clean.length, text: clean };
      done++;
      process.stdout.write(`\r  page ${done}/${pageCount} (${Math.round((Date.now() - started) / 1000)}s)   `);
    }
  });
  process.stdout.write('\n');

  if (results.some((result) => !result)) {
    throw new Error('one or more pages were not transcribed');
  }
  const pages = results;

  const text = pages.map((p) => p.text).join('\n\n').trim();
  const verification = computeVerification(pdfBuffer, text);
  if (verification) {
    console.log(
      `  native-text recall: ${(verification.recall * 100).toFixed(1)}% ` +
        `(${verification.missingWordCount}/${verification.nativeWordCount} words missing)`,
    );
    if (verification.recall < MIN_NATIVE_RECALL) {
      throw new Error(
        `native-text recall ${(verification.recall * 100).toFixed(1)}% is below ${MIN_NATIVE_RECALL * 100}%`,
      );
    }
  } else {
    console.log('  no usable PDF text layer; skipping native-text recall check');
  }

  const record: StoredMarkScheme = {
    id: paper.id,
    subject: paper.subject,
    examBoard: paper.examBoard,
    year: paper.year,
    paper: paper.paper,
    sourceUrl: paper.markSchemeUrl,
    provider: 'kilo',
    model: MODEL,
    transcribedAt: new Date().toISOString(),
    pageCount,
    charCount: text.length,
    pages: pages.map(({ page, chars }) => ({ page, chars })),
    verification,
    text,
  };

  const problems = validate(record);
  if (problems.length > 0) {
    throw new Error(`validation failed: ${problems.join('; ')}`);
  }

  await saveRecord(record);
  console.log(`  saved ${path.join(OUT_DIR, `${paper.id}.json`)} (${record.charCount} chars)`);
  return record;
}

async function main() {
  const papers = FEATURED_PAPERS.filter((p) => ONLY.length === 0 || ONLY.includes(p.id));

  if (VALIDATE_ONLY) {
    let failed = 0;
    for (const paper of papers) {
      const record = await loadExisting(paper.id);
      if (!record) {
        console.error(`✗ ${paper.id}: missing`);
        failed++;
        continue;
      }
      const problems = validate(record);
      if (problems.length > 0) {
        console.error(`✗ ${paper.id}: ${problems.join('; ')}`);
        failed++;
      } else {
        console.log(`✓ ${paper.id}: ${record.charCount} chars, ${record.pageCount} pages, model ${record.model}`);
      }
    }
    if (failed > 0) {
      console.error(`\n${failed} mark scheme(s) failed validation.`);
      process.exit(1);
    }
    console.log(`\nAll ${papers.length} mark scheme(s) valid.`);
    return;
  }

  if (VERIFY_ONLY) {
    let failed = 0;
    for (const paper of papers) {
      const record = await loadExisting(paper.id);
      if (!record) {
        console.error(`✗ ${paper.id}: missing`);
        failed++;
        continue;
      }
      try {
        const pdfBuffer = await fetchPdf(paper.markSchemeUrl);
        record.verification = computeVerification(pdfBuffer, record.text);
        const problems = validate(record);
        if (problems.length > 0) throw new Error(problems.join('; '));
        await saveRecord(record);
        const recall = record.verification
          ? `${(record.verification.recall * 100).toFixed(1)}% native-text recall`
          : 'no native text layer';
        console.log(`✓ ${paper.id}: ${record.charCount} chars, ${record.pageCount} pages, ${recall}`);
      } catch (error) {
        const message = (error as Error).message || String(error);
        console.error(`✗ ${paper.id}: ${message}`);
        failed++;
      }
    }
    if (failed > 0) {
      console.error(`\n${failed} mark scheme(s) failed verification.`);
      process.exit(1);
    }
    console.log(`\nAll ${papers.length} mark scheme(s) verified.`);
    return;
  }

  const kilo = AI ? buildKilo() : null;
  const failures: { id: string; error: string }[] = [];
  for (const paper of papers) {
    const existing = FORCE ? null : await loadExisting(paper.id);
    if (existing) {
      const problems = validate(existing);
      const staleSource = !AI && existing.provider !== 'pdftotext';
      if (problems.length === 0 && !staleSource) {
        console.log(`\n=== ${paper.id} — already transcribed, skipping (${existing.charCount} chars) ===`);
        continue;
      }
      if (staleSource) {
        console.log(`\n=== ${paper.id} — replacing ${existing.provider} text with the PDF text layer ===`);
      } else {
        console.log(`\n=== ${paper.id} — existing file invalid (${problems.join('; ')}), regenerating ===`);
      }
    }
    try {
      if (kilo) await transcribePaper(kilo, paper);
      else await transcribeFromPdfText(paper);
    } catch (error) {
      const message = (error as Error).message || String(error);
      console.error(`✗ ${paper.id} failed: ${message}`);
      failures.push({ id: paper.id, error: message });
    }
  }

  console.log(`\nDone. ${papers.length - failures.length}/${papers.length} succeeded.`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  ✗ ${failure.id}: ${failure.error}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
