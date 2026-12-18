import { BEARER_PREFIX, type TokenSource } from "../auth/index.ts";
import { sanitize, type UsageRecord } from "./record.ts";
import {
  BACKOFF_EXPONENT_BASE,
  CLOSED_REASON,
  CONTENT_TYPE_JSON,
  DEFAULT_BACKOFF_BASE_MS,
  HTTP_POST,
  JITTER_FRACTION,
  MAX_BACKOFF_MS,
  MAX_FLUSH_MS,
  MAX_RETRY_AFTER_MS,
  MIN_COUNT,
  MIN_RETRIES,
  REDIRECT_MODE,
  REQUEST_TIMEOUT_STATUS,
  RETRIES_EXHAUSTED_REASON,
  RETRY_AFTER_HEADER,
  RETRY_AFTER_PATTERN,
  SERVER_ERROR_STATUS,
  SUCCESS_MAX_STATUS,
  SUCCESS_MIN_STATUS,
  UNAUTHORIZED_STATUS,
  TOO_MANY_REQUESTS_STATUS,
  TRAILING_SLASHES,
  USAGE_PATH,
  UsageHeader,
} from "./constants.ts";

export interface UsageSinkOptions {
  url: string;
  caller: string;
  tokens: TokenSource;
  batchSize: number;
  flushMs: number;
  queueMax: number;
  retries: number;
  timeoutMs: number;
  backoffBaseMs?: number;
  fetch?: typeof fetch;
  onError?: (message: string) => void;
}

interface Attempt {
  status: number | null;
  retryable: boolean;
  retryAfterMs: number | null;
}

const isSuccess = (status: number): boolean => status >= SUCCESS_MIN_STATUS && status <= SUCCESS_MAX_STATUS;

const isRetryable = (status: number): boolean =>
  status === REQUEST_TIMEOUT_STATUS || status === TOO_MANY_REQUESTS_STATUS || status >= SERVER_ERROR_STATUS;

const bounded = (name: string, value: number, min: number, max = Number.POSITIVE_INFINITY): number => {
  if (!Number.isFinite(value) || value < min || value > max) throw new TypeError(`${name} must be a finite number between ${min} and ${max}`);
  return value;
};

const retryAfterOf = (value: string | null): number | null => {
  if (value === null || !RETRY_AFTER_PATTERN.test(value)) return null;
  return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
};

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

export class HttpUsageSink {
  readonly #queue: UsageRecord[] = [];
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #tokens: TokenSource;
  readonly #batchSize: number;
  readonly #queueMax: number;
  readonly #retries: number;
  readonly #timeoutMs: number;
  readonly #backoffBaseMs: number;
  readonly #fetch: typeof fetch;
  readonly #onError: (message: string) => void;
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #abort = new AbortController();
  #dropped = 0;
  #inFlight: Promise<void> | undefined;
  #closed = false;

  constructor(options: UsageSinkOptions) {
    this.#batchSize = bounded("batchSize", options.batchSize, MIN_COUNT);
    this.#queueMax = bounded("queueMax", options.queueMax, MIN_COUNT);
    const flushMs = bounded("flushMs", options.flushMs, MIN_COUNT, MAX_FLUSH_MS);
    this.#retries = bounded("retries", options.retries, MIN_RETRIES);
    this.#timeoutMs = bounded("timeoutMs", options.timeoutMs, MIN_COUNT);
    this.#endpoint = `${options.url.replace(TRAILING_SLASHES, "")}${USAGE_PATH}`;
    this.#headers = {
      [UsageHeader.ContentType]: CONTENT_TYPE_JSON,
      [UsageHeader.Caller]: options.caller,
    };
    this.#tokens = options.tokens;
    this.#backoffBaseMs = options.backoffBaseMs === undefined ? DEFAULT_BACKOFF_BASE_MS : bounded("backoffBaseMs", options.backoffBaseMs, MIN_COUNT);
    this.#fetch = options.fetch ?? fetch;
    this.#onError = options.onError ?? (() => {});
    this.#timer = setInterval(() => void this.#flush(), flushMs);
    this.#timer.unref();
  }

  push(record: unknown): void {
    try {
      const clean = sanitize(record);
      if (!clean) return;
      if (this.#closed || this.#queue.length >= this.#queueMax) {
        this.#dropped++;
        return;
      }
      this.#queue.push(clean);
      if (this.#queue.length >= this.#batchSize) void this.#flush();
    } catch {}
  }

  async close(deadlineMs: number): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    const expire = setTimeout(() => this.#abort.abort(), deadlineMs);
    expire.unref();
    try {
      while (!this.#abort.signal.aborted && (this.#inFlight || this.#queue.length > 0)) {
        await (this.#inFlight ?? this.#flush());
      }
    } finally {
      clearTimeout(expire);
    }
    this.#dropped += this.#queue.splice(0).length;
    this.#reportDrops();
  }

  #flush(): Promise<void> {
    if (this.#inFlight) return this.#inFlight;
    this.#reportDrops();
    const batch = this.#queue.splice(0, this.#batchSize);
    if (batch.length === 0) return Promise.resolve();
    const sending = this.#send(batch).finally(() => {
      this.#inFlight = undefined;
      if (!this.#closed && this.#queue.length >= this.#batchSize) void this.#flush();
    });
    this.#inFlight = sending;
    return sending;
  }

  #reportDrops(): void {
    if (this.#dropped === 0) return;
    const count = this.#dropped;
    this.#dropped = 0;
    this.#report(`usage sink dropped ${count} records (queue full or closed)`);
  }

  async #send(batch: UsageRecord[]): Promise<void> {
    const body = JSON.stringify({ records: batch });
    const key = crypto.randomUUID();
    for (let attempt = 0; ; attempt++) {
      const result = await this.#post(body, key);
      if (result.status !== null && isSuccess(result.status)) return;
      const exhausted = attempt >= this.#retries;
      const aborted = this.#abort.signal.aborted;
      if (!result.retryable || exhausted || aborted) {
        const why = result.status !== null && !result.retryable ? `status ${result.status}` : aborted ? CLOSED_REASON : RETRIES_EXHAUSTED_REASON;
        this.#report(`usage sink dropped a batch of ${batch.length} records (${why}) after ${attempt + 1} attempt(s)`);
        return;
      }
      await delay(result.retryAfterMs ?? this.#backoff(attempt), this.#abort.signal);
    }
  }

  #backoff(attempt: number): number {
    const base = Math.min(MAX_BACKOFF_MS, this.#backoffBaseMs * BACKOFF_EXPONENT_BASE ** attempt);
    return Math.min(MAX_BACKOFF_MS, base * (1 + Math.random() * JITTER_FRACTION));
  }

  async #post(body: string, key: string): Promise<Attempt> {
    if (this.#abort.signal.aborted) return { status: null, retryable: false, retryAfterMs: null };
    try {
      let token = await this.#tokens.get();
      let res = await this.#sendOnce(token, body, key);
      if (res.status === UNAUTHORIZED_STATUS) {
        void res.body?.cancel().catch(() => {});
        this.#tokens.invalidate(token);
        token = await this.#tokens.get();
        res = await this.#sendOnce(token, body, key);
      }
      void res.body?.cancel().catch(() => {});
      const retryAfterMs = res.status === TOO_MANY_REQUESTS_STATUS ? retryAfterOf(res.headers.get(RETRY_AFTER_HEADER)) : null;
      return { status: res.status, retryable: isRetryable(res.status), retryAfterMs };
    } catch {
      return { status: null, retryable: true, retryAfterMs: null };
    }
  }

  #sendOnce(token: string, body: string, key: string): Promise<Response> {
    return this.#fetch(this.#endpoint, {
      method: HTTP_POST,
      headers: { ...this.#headers, [UsageHeader.Authorization]: `${BEARER_PREFIX}${token}`, [UsageHeader.IdempotencyKey]: key },
      body,
      redirect: REDIRECT_MODE,
      signal: AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), this.#abort.signal]),
    });
  }

  #report(message: string): void {
    try {
      this.#onError(message);
    } catch {}
  }
}
