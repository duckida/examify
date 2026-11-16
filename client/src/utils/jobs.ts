const POLL_INTERVAL_MS = 2000;
const MAX_POLL_FAILURES = 5;

export class JobError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = 'JobError';
  }
}

async function readError(res: Response, fallback: string): Promise<string> {
  const text = await res.text();
  try {
    const err = JSON.parse(text);
    if (err?.error) return err.error;
  } catch {
    // Non-JSON body (e.g. a bare "Bad Gateway" from the reverse proxy)
  }
  return `${fallback} (HTTP ${res.status})`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Starts a server-side job and polls until it finishes, so no single HTTP
 * request stays open long enough to hit a reverse proxy's timeout.
 */
export async function runJob<T>(
  kind: 'mark' | 'parse',
  payload: unknown,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const { signal, timeoutMs = 10 * 60 * 1000 } = opts;

  const start = await fetch(`/api/jobs/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!start.ok) throw new JobError(await readError(start, 'Could not start request'), start.status);
  const { jobId } = await start.json();

  const deadline = Date.now() + timeoutMs;
  let failures = 0;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS, signal);
    let res: Response;
    try {
      res = await fetch(`/api/jobs/${jobId}`, { signal });
    } catch (err: any) {
      if (err.name === 'AbortError') throw err;
      if (++failures >= MAX_POLL_FAILURES) throw new JobError('Lost connection to the server.');
      continue;
    }
    // A proxy/restart blip: keep polling a few times before giving up.
    if (res.status >= 502 && res.status <= 504) {
      if (++failures >= MAX_POLL_FAILURES) {
        throw new JobError(`Couldn't reach the app server (HTTP ${res.status}). It may be restarting — try again in a moment.`, res.status);
      }
      continue;
    }
    failures = 0;
    if (res.status === 404) throw new JobError(await readError(res, 'Request expired'), 404);
    if (!res.ok) throw new JobError(await readError(res, 'Request failed'), res.status);

    const data = await res.json();
    if (data.status === 'done') return data.result as T;
    if (data.status === 'error') throw new JobError(data.error || 'Request failed');
  }
  throw new JobError('Timed out waiting for the AI response.');
}
