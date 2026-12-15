import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { execFile } from 'child_process';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { google } from '@ai-sdk/google';
import { generateText } from 'ai';
import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { pdf } from 'pdf-to-img';

const app = express();
const PORT = process.env.PORT || 3001;

const MAX_PDF_BYTES = 35 * 1024 * 1024;
const MAX_PDF_BASE64_CHARS = Math.ceil((MAX_PDF_BYTES * 4) / 3);
const MAX_IMAGE_BASE64_CHARS = 40 * 1024 * 1024;
const MAX_RENDER_PAGE = 1000;
const PDF_FETCH_TIMEOUT_MS = 30_000;
const MAX_PDF_REDIRECTS = 5;

if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// The client is normally served from the same origin (directly by this server
// or through Vite's /api proxy), so only allow configured dev/extra origins.
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS ??
    'http://localhost:5173,http://127.0.0.1:5173,http://[::1]:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) callback(null, true);
    else callback(null, false);
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type'],
  maxAge: 600,
}));
app.use(express.json({ limit: '50mb' }));

function rateLimit(windowMs: number, max: number): express.RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    if (hits.size >= 10_000) {
      for (const [key, entry] of hits) {
        if (entry.resetAt <= now) hits.delete(key);
      }
      if (hits.size >= 10_000) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
    }
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      res.status(429).json({ error: 'Too many requests, please try again later.' });
      return;
    }
    next();
  };
}

const expensiveLimiter = rateLimit(60_000, 120);

// --- SSRF-safe PDF fetching ------------------------------------------------
// Users can paste arbitrary paper URLs, so never let the server talk to private
// or loopback addresses. Resolve the host, reject internal ranges, then pin the
// connection to the validated address while keeping the original Host/SNI.

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIPv6(input: string): number[] | null {
  let value = input.toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  // Convert a trailing dotted-quad (e.g. ::ffff:127.0.0.1) to two hex groups.
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':');
    const v4 = value.slice(colon + 1);
    if (net.isIPv4(v4) !== true) return null;
    const octets = v4.split('.').map(Number);
    const hex = `${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
    value = `${value.slice(0, colon + 1)}${hex}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string) => (part ? part.split(':') : []);
  let groups: string[];
  if (halves.length === 2) {
    const left = parseGroups(halves[0]);
    const right = parseGroups(halves[1]);
    if (left.length + right.length >= 8) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  } else {
    groups = parseGroups(value);
    if (groups.length !== 8) return null;
  }

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const parsed = parseInt(group, 16);
    bytes.push((parsed >> 8) & 0xff, parsed & 0xff);
  }
  return bytes;
}

function isPrivateIPv6(ip: string): boolean {
  const b = parseIPv6(ip);
  if (!b) return true;
  // Only global unicast (2000::/3) is acceptable; reject loopback, link-local,
  // ULA, multicast, IPv4-mapped/compatible and documentation ranges.
  if ((b[0] & 0xe0) !== 0x20) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // 2001::/32 Teredo
  if (b[0] === 0x20 && b[1] === 0x02) return true; // 2002::/16 6to4
  return false;
}

function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) return isPrivateIPv6(ip);
  return true;
}

// Strip IPv6 brackets that URL.hostname includes.
function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '');
}

function parseExternalUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'Only http and https URLs are allowed');
  }
  if (url.username || url.password) {
    throw new HttpError(400, 'URLs with embedded credentials are not allowed');
  }
  const host = bareHostname(url.hostname).toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    throw new HttpError(400, 'URL points to a disallowed host');
  }
  if (net.isIP(host) && isPrivateAddress(host)) {
    throw new HttpError(400, 'URL points to a disallowed address');
  }
  return url;
}

interface ResolvedAddress {
  address: string;
  family: number;
}

async function resolvePublicAddress(hostname: string): Promise<ResolvedAddress> {
  const host = bareHostname(hostname);
  const literalFamily = net.isIP(host);
  if (literalFamily) {
    if (isPrivateAddress(host)) throw new HttpError(400, 'URL points to a disallowed address');
    return { address: host, family: literalFamily };
  }
  let results: dns.LookupAddress[];
  try {
    results = await dns.promises.lookup(host, { all: true, verbatim: false });
  } catch {
    throw new HttpError(502, 'Could not resolve the URL host');
  }
  if (results.length === 0) throw new HttpError(502, 'Could not resolve the URL host');
  for (const result of results) {
    if (isPrivateAddress(result.address)) {
      throw new HttpError(400, 'URL points to a disallowed address');
    }
  }
  // Prefer IPv4 when both families are available.
  const chosen = results.find((r) => r.family === 4) ?? results[0];
  return { address: chosen.address, family: chosen.family };
}

interface PdfFetchResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestPdf(url: URL, resolved: ResolvedAddress, timeoutMs: number): Promise<PdfFetchResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request({
      protocol: url.protocol,
      hostname: bareHostname(url.hostname),
      port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Examify/1.0)',
        Accept: 'application/pdf,*/*;q=0.8',
      },
      timeout: timeoutMs,
      lookup: ((_hostname: string, options: any, callback: any) => {
        if (typeof options === 'function') {
          callback = options;
          options = {};
        }
        if (options?.all) {
          callback(null, [{ address: resolved.address, family: resolved.family }]);
        } else {
          callback(null, resolved.address, resolved.family);
        }
      }) as any,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.resume();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status, headers: response.headers, body: Buffer.alloc(0) });
        }
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_PDF_BYTES) {
          request.destroy(new HttpError(413, 'PDF is too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, headers: response.headers, body: Buffer.concat(chunks) });
      });
      response.on('error', fail);
    });

    timer = setTimeout(
      () => request.destroy(new HttpError(504, 'PDF download timed out')),
      timeoutMs,
    );
    request.on('timeout', () => request.destroy(new HttpError(504, 'PDF download timed out')));
    request.on('error', fail);
    request.end();
  });
}

async function fetchPdfFromUrl(rawUrl: string): Promise<Buffer> {
  let current = parseExternalUrl(rawUrl);
  const deadline = Date.now() + PDF_FETCH_TIMEOUT_MS;

  for (let redirects = 0; redirects <= MAX_PDF_REDIRECTS; redirects++) {
    const resolved = await resolvePublicAddress(current.hostname);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new HttpError(504, 'PDF download timed out');

    const { status, headers, body } = await requestPdf(current, resolved, remaining);

    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = headers.location;
      if (!location) throw new HttpError(502, 'Upstream redirect is missing a location');
      if (redirects === MAX_PDF_REDIRECTS) throw new HttpError(502, 'Too many redirects');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new HttpError(502, 'Invalid redirect URL');
      }
      current = parseExternalUrl(next.toString());
      continue;
    }

    if (status < 200 || status >= 300) {
      throw new HttpError(502, `Failed to fetch PDF (HTTP ${status})`);
    }
    const contentType = String(headers['content-type'] ?? '').toLowerCase();
    const hasPdfMagic = body.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    if (!contentType.includes('application/pdf') && !hasPdfMagic) {
      throw new HttpError(502, 'URL did not return a PDF');
    }
    return body;
  }
  throw new HttpError(502, 'Too many redirects');
}

app.get('/api/fetch-pdf', expensiveLimiter, async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== 'string') {
      res.status(400).json({ error: 'URL parameter required' });
      return;
    }
    const buffer = await fetchPdfFromUrl(url);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Length', String(buffer.length));
    res.send(buffer);
  } catch (error: any) {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('PDF fetch error:', error);
    res.status(502).json({ error: 'Failed to fetch PDF' });
  }
});

app.post('/api/render-page', expensiveLimiter, async (req, res) => {
  try {
    const { pdfData, pageNumber } = req.body ?? {};
    if (typeof pdfData !== 'string' || pdfData.length < 100) {
      res.status(400).json({ error: 'No PDF data provided' });
      return;
    }
    if (pdfData.length > MAX_PDF_BASE64_CHARS) {
      res.status(413).json({ error: 'PDF is too large' });
      return;
    }
    const page = pageNumber === undefined || pageNumber === null ? 1 : Number(pageNumber);
    if (!Number.isInteger(page) || page < 1 || page > MAX_RENDER_PAGE) {
      res.status(400).json({ error: 'Invalid page number' });
      return;
    }

    const dataUrl = `data:application/pdf;base64,${pdfData}`;
    const renderPromise = (async () => {
      const doc = await pdf(dataUrl, { scale: 2 });
      try {
        return await doc.getPage(page);
      } finally {
        doc.destroy();
      }
    })();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Page render timed out')), 30000),
    );

    const pageBuffer = await Promise.race([renderPromise, timeoutPromise]);
    const base64 = pageBuffer.toString('base64');
    res.json({ image: base64 });
  } catch (error: any) {
    console.error('Page render error:', error);
    res.status(500).json({ error: 'Failed to render page' });
  }
});


// Pre-transcribed mark schemes for the Featured Papers. Generated by
// scripts/transcribe-mark-schemes.ts so they never need to be parsed again.
const MARK_SCHEMES_DIR = path.join(__dirname, '../data/mark-schemes');
const MARK_SCHEME_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

app.get('/api/mark-schemes/:id', async (req, res) => {
  const { id } = req.params;
  if (!MARK_SCHEME_ID_RE.test(id)) {
    res.status(400).json({ error: 'Invalid mark scheme id' });
    return;
  }
  try {
    const raw = await fs.promises.readFile(path.join(MARK_SCHEMES_DIR, `${id}.json`), 'utf8');
    const record = JSON.parse(raw);
    if (typeof record?.text !== 'string' || !record.text.trim()) {
      res.status(500).json({ error: 'Stored mark scheme is empty' });
      return;
    }
    res.set('Cache-Control', 'public, max-age=86400');
    res.json({
      id: record.id,
      text: record.text,
      model: record.model,
      transcribedAt: record.transcribedAt,
      pageCount: record.pageCount,
      charCount: record.charCount,
    });
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      res.status(404).json({ error: 'No stored transcription for this paper' });
      return;
    }
    console.error('Mark scheme cache read error:', error);
    res.status(500).json({ error: 'Failed to read stored mark scheme' });
  }
});

const HACKCLUB_MODEL = 'deepseek/deepseek-v4.1-flash';
const HACKCLUB_PARSING_MODEL = 'google/gemini-3.5-flash-lite';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const KILO_BASE_URL = 'https://api.kilo.ai/api/gateway';
const KILO_MODEL = process.env.KILO_MODEL || 'particle-ai/particle-1:free';
const MAX_RETRIES = 3;
const MAX_PARSE_PAGES = 50;

function pickOption<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}
const GEMINI_THINKING_LEVEL = pickOption(
  process.env.GEMINI_THINKING_LEVEL,
  ['minimal', 'low', 'medium', 'high'] as const,
  'medium',
);

type Kind = 'mark' | 'parse';
type ProviderName = 'gemini' | 'kilo' | 'hackclub';
type Model = Parameters<typeof generateText>[0]['model'];

// Per-attempt AI timeouts. Requests no longer pass through the proxy's ~30s
// limit (they run as polled jobs), so these can be generous.
const TIMEOUTS_MS: Record<ProviderName, Record<Kind, number>> = {
  gemini: { parse: 120_000, mark: 90_000 },
  kilo: { parse: 240_000, mark: 180_000 },
  hackclub: { parse: 240_000, mark: 180_000 },
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface Provider {
  name: ProviderName;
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
  if (process.env.KILO_API_KEY) {
    const kilo = createOpenRouter({ apiKey: process.env.KILO_API_KEY, baseUrl: KILO_BASE_URL });
    providers.push({
      name: 'kilo',
      model: kilo(KILO_MODEL),
      pdfAsFile: true,
      shrinkImages: true,
      providerOptions: (k, enableReasoning) =>
        k === 'mark'
          ? { openrouter: { reasoning: { enabled: enableReasoning !== false, effort: 'medium' } } }
          : undefined,
    });
  }
  if (providers.length === 0) {
    throw new HttpError(500, 'No AI API key configured on the server. Set GOOGLE_GENERATIVE_AI_API_KEY or KILO_API_KEY for the Free endpoint, or provide a Hack Club AI API key.');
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

// An AI "answer" that is really a refusal / apology isn't a transcription.
const OCR_REFUSAL_PATTERNS = [
  /\bas an ai\b/i,
  /\bi (?:can(?:no|')t|am unable to)\b/i,
  /\bi'?m sorry\b/i,
  /\bunable to (?:transcribe|read|extract)\b/i,
];

function isOcrRefusal(text: string): boolean {
  // Only a short message reads as a refusal; a full transcript that happens
  // to contain such a phrase is still a transcript.
  if (textWeight(text) > 600) return false;
  return OCR_REFUSAL_PATTERNS.some((re) => re.test(text));
}

// --- PDF text extraction fallback -----------------------------------------
// If AI OCR keeps failing, fall back to the PDF's own embedded text layer.
// A PDF with no text, or only a little of it (e.g. a scanned image PDF),
// can't be recovered this way and parsing fails.
const MIN_PDF_TEXT_CHARS = 100;
const PDFTOTEXT_TIMEOUT_MS = 30_000;

// pdfjs-dist ships ESM only; this server compiles to CommonJS, so use a
// native dynamic import that TypeScript won't rewrite to require().
const dynamicImport: (specifier: string) => Promise<any> =
  new Function('specifier', 'return import(specifier)') as any;

function cleanExtractedText(raw: string): string {
  return raw
    .replace(/\r/g, '')
    .replace(/\f/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Measures how much real text is present, ignoring whitespace/punctuation. */
function textWeight(text: string): number {
  return text.replace(/[^a-zA-Z0-9]/g, '').length;
}

function hasSufficientText(text: string): boolean {
  return textWeight(text) >= MIN_PDF_TEXT_CHARS;
}

/** PDF text extraction via poppler's pdftotext, preserving layout. */
function extractPdfTextPdftotext(pdfBuffer: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'pdftotext',
      ['-layout', '-f', '1', '-l', String(MAX_PARSE_PAGES), '-', '-'],
      { maxBuffer: 100 * 1024 * 1024, encoding: 'utf8', timeout: PDFTOTEXT_TIMEOUT_MS },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    // If the process can't be spawned / exits early, stdin may EPIPE.
    child.stdin?.on('error', () => { /* handled by callback */ });
    child.stdin?.end(pdfBuffer);
  });
}

/** Pure-JS PDF text extraction via pdfjs-dist (bundled with pdf-to-img). */
async function extractPdfTextPdfjs(pdfBuffer: Buffer): Promise<string> {
  const pdfjs: any = await dynamicImport('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(pdfBuffer);
  // Ship pdfjs's standard fonts + CMaps so non-standard encodings still decode.
  const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const doc = await pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
    standardFontDataUrl: `${path.join(pdfjsDir, 'standard_fonts')}${path.sep}`,
    cMapUrl: `${path.join(pdfjsDir, 'cmaps')}${path.sep}`,
    cMapPacked: true,
  }).promise;
  try {
    const parts: string[] = [];
    const pageCount = Math.min(doc.numPages ?? 0, MAX_PARSE_PAGES);
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      let pageText = '';
      for (const item of content.items ?? []) {
        if (typeof item?.str !== 'string') continue;
        pageText += item.str;
        pageText += item.hasEOL ? '\n' : ' ';
      }
      parts.push(pageText);
    }
    return parts.join('\n\n');
  } finally {
    try { await doc.destroy?.(); } catch { /* ignore */ }
    try { await doc.loadingTask?.destroy?.(); } catch { /* ignore */ }
  }
}

/**
 * Extracts text straight from the PDF's embedded text layer. Tries poppler's
 * pdftotext first, then falls back to pure-JS pdfjs extraction, returning
 * whichever yields the most text. Returns '' if nothing can be extracted.
 */
async function extractPdfText(pdfBase64: string): Promise<string> {
  const pdfBuffer = Buffer.from(pdfBase64, 'base64');
  let best = '';
  const consider = (candidate: string) => {
    const cleaned = cleanExtractedText(candidate);
    if (textWeight(cleaned) > textWeight(best)) best = cleaned;
  };

  try {
    consider(await extractPdfTextPdftotext(pdfBuffer));
  } catch (error) {
    console.warn('pdftotext extraction failed:', describeError(error));
  }

  if (!hasSufficientText(best)) {
    try {
      consider(await extractPdfTextPdfjs(pdfBuffer));
    } catch (error) {
      console.warn('pdfjs text extraction failed:', describeError(error));
    }
  }

  return best;
}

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
  if (markSchemePdf.length > MAX_PDF_BASE64_CHARS) {
    throw new HttpError(413, 'Mark scheme PDF is too large');
  }
  return async () => {
    let pageImages: Promise<string[]> | undefined;
    let aiOcrError: unknown;
    try {
      const providers = buildProviders({ aiProvider, hackClubApiKey, modelName: model, kind: 'parse' });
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
      const text = result.text.trim();
      if (text && !isOcrRefusal(text)) return { text };
      // AI OCR "succeeded" but produced nothing usable: treat as a failure.
      aiOcrError = new Error(text ? 'AI OCR returned a refusal' : 'AI OCR returned no text');
    } catch (error) {
      aiOcrError = error;
    }

    // AI OCR failed on every attempt across every provider: fall back to
    // extracting text directly from the PDF itself.
    console.warn(`[parse] AI OCR failed on all attempts, falling back to PDF text extraction: ${describeError(aiOcrError)}`);

    let pdfText = '';
    try {
      pdfText = await extractPdfText(markSchemePdf);
    } catch (error) {
      console.error('[parse] PDF text extraction failed:', describeError(error));
    }

    if (hasSufficientText(pdfText)) {
      console.warn(`[parse] using PDF text extraction fallback (${pdfText.length} chars)`);
      return { text: pdfText };
    }

    // No, or too little, text in the PDF to recover anything from.
    console.error('[parse] no usable text in PDF; parsing failed');
    throw new HttpError(500, 'Parsing failed');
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
- breakdown: array of { criterion: string, awarded: boolean, marks: number, maxMarks: number }, one entry per question or mark scheme point. marks is the marks awarded for that entry (0 when not awarded). maxMarks is the total marks available for that entry and must always be greater than 0. score must equal the sum of marks, and totalMarks the sum of maxMarks.
- howToGainMarks (string): markdown-formatted guidance. Use bullet lists (-) with bold (**) for emphasis. For each mark not awarded, state the mark scheme point/definition needed and what the student should add or change to earn it. Be specific and actionable. If the student got full marks, set this to an empty string.`;

function prepareMark(body: any): Executor {
  const { image, pageText, textBoxesText, parsedMarkSchemeText, questionContext, aiProvider, hackClubApiKey, markingModel, enableReasoning } = body ?? {};
  if (typeof image !== 'string' || image.length < 100) {
    throw new HttpError(400, 'Invalid image data');
  }
  if (image.length > MAX_IMAGE_BASE64_CHARS) {
    throw new HttpError(413, 'Image is too large');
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
app.post('/api/parse-mark-scheme', expensiveLimiter, syncRoute('parse'));
app.post('/api/mark', expensiveLimiter, syncRoute('mark'));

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

app.post('/api/jobs/:kind', expensiveLimiter, (req, res) => {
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
