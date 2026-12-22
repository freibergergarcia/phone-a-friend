/**
 * Ollama backend implementation.
 *
 * Unlike Codex/Gemini (subprocess CLI), Ollama is an HTTP API backend
 * using native fetch to POST to localhost:11434/api/chat.
 *
 * Sandbox is a no-op — Ollama is pure inference.
 */

import { longFetch } from './http-fetch.js';
import {
  type BackendCapabilities,
  type BackendRunOptions,
  BackendError,
  registerBackend,
  type Backend,
  type SandboxMode,
} from './index.js';
import { parseNDJSONStream } from '../stream-parsers.js';

const DEFAULT_HOST = 'http://localhost:11434';
const DEFAULT_PORT = '11434';

/**
 * Base URL for the Ollama server, from `OLLAMA_HOST`, read the way Ollama's
 * own client reads it (checked against the 0.40.14 client): surrounding
 * whitespace and trailing slashes are dropped, a value without a scheme is
 * http, and a scheme-less value without a port gets 11434. A value with a
 * scheme keeps that scheme's own default port, as it does for Ollama.
 *
 * Before this the value was used as written, so `127.0.0.1:11434`, the form
 * Ollama documents, made every request fail as an invalid URL.
 */
export function ollamaBaseUrl(raw: string | null | undefined): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) return DEFAULT_HOST;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;

  const slash = value.indexOf('/');
  let hostport = slash === -1 ? value : value.slice(0, slash);
  const path = slash === -1 ? '' : value.slice(slash);

  // A bare IPv6 address has several colons and none of them is a port.
  if (!hostport.startsWith('[') && (hostport.match(/:/g)?.length ?? 0) > 1) {
    hostport = `[${hostport}]`;
  }
  if (hostport.startsWith(':')) hostport = `localhost${hostport}`;
  if (!/:\d+$/.test(hostport)) hostport = `${hostport}:${DEFAULT_PORT}`;
  return `http://${hostport}${path}`;
}

export class OllamaBackendError extends BackendError {
  constructor(message: string) {
    super(message);
    this.name = 'OllamaBackendError';
  }
}

/**
 * Throws when Ollama's final response says the answer was cut off. Ollama ends
 * such a run normally (HTTP 200, `done: true`) with `done_reason: "length"`
 * when generation stopped at a limit: the model's `num_predict` or, when that
 * is unset, Ollama's own cap of several times the context length (0.40.14
 * source; a repeating model runs into it). Any other value, and no value at
 * all, is a finished answer.
 */
function assertNotTruncated(final: Record<string, unknown>): void {
  if (final.done_reason !== 'length') return;
  throw new OllamaBackendError(
    'Ollama stopped at a token limit (done_reason: "length"), so the answer is incomplete. ' +
      'Ask for a shorter answer, or raise the limit: num_predict if the model\'s Modelfile sets it, otherwise the ' +
      'context length (OLLAMA_CONTEXT_LENGTH on the Ollama server, or num_ctx in the Modelfile).',
  );
}

export class OllamaBackend implements Backend {
  readonly name = 'ollama';
  readonly localFileAccess = false;
  readonly capabilities: BackendCapabilities = {
    resumeStrategy: 'transcript-replay',
    requiresClientSessionId: false,
  };
  readonly allowedSandboxes: ReadonlySet<SandboxMode> = new Set<SandboxMode>([
    'read-only',
    'workspace-write',
    'danger-full-access',
  ]);

  async run(opts: BackendRunOptions): Promise<string> {
    const host = ollamaBaseUrl(opts.env.OLLAMA_HOST);
    const model = opts.model ?? opts.env.OLLAMA_MODEL ?? undefined;
    const prompt = opts.schema
      ? injectSchemaPrompt(opts.prompt, opts.schema)
      : opts.prompt;
    const history = opts.sessionHistory ?? [];

    const body: Record<string, unknown> = {
      messages: [...history, { role: 'user', content: prompt }],
      stream: false,
    };
    if (model) body.model = model;
    if (opts.schema) body.format = ollamaFormatForSchema(opts.schema);

    const url = `${host}/api/chat`;
    const controller = new AbortController();
    const timer = opts.timeoutSeconds > 0
      ? setTimeout(() => controller.abort(), opts.timeoutSeconds * 1000)
      : undefined;

    let data: Record<string, unknown>;
    try {
      const resp = await longFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!resp.ok) {
        let body = '';
        try { body = await resp.text(); } catch { /* ignore */ }
        throw new OllamaBackendError(
          `Ollama returned HTTP ${resp.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
        );
      }

      let raw: unknown;
      try {
        raw = await resp.json();
      } catch (err: unknown) {
        // The limit fired while reading the body: that is a timeout, not bad JSON.
        if (controller.signal.aborted) throw err;
        throw new OllamaBackendError(
          `Ollama returned invalid JSON (HTTP ${resp.status})`,
        );
      }
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new OllamaBackendError('Ollama returned JSON that is not a response object');
      }
      data = raw as Record<string, unknown>;
    } catch (err: unknown) {
      if (err instanceof OllamaBackendError) throw err;
      clearTimeout(timer);
      return this.diagnoseAndThrow(host, err, opts.timeoutSeconds);
    } finally {
      clearTimeout(timer);
    }

    // Handle error field in response body
    if (data.error) {
      throw new OllamaBackendError(`Ollama error: ${data.error}`);
    }
    if (data.done === false) {
      throw new OllamaBackendError('Ollama returned an incomplete response');
    }
    assertNotTruncated(data);

    const message = data.message as Record<string, unknown> | undefined;
    const content = typeof message?.content === 'string' ? message.content.trim() : '';

    if (!content) {
      throw new OllamaBackendError(
        'Ollama completed without producing output',
      );
    }
    return content;
  }

  async *runStream(opts: BackendRunOptions): AsyncGenerator<string> {
    const host = ollamaBaseUrl(opts.env.OLLAMA_HOST);
    const model = opts.model ?? opts.env.OLLAMA_MODEL ?? undefined;
    const prompt = opts.schema
      ? injectSchemaPrompt(opts.prompt, opts.schema)
      : opts.prompt;
    const history = opts.sessionHistory ?? [];

    const body: Record<string, unknown> = {
      messages: [...history, { role: 'user', content: prompt }],
      stream: true,
    };
    if (model) body.model = model;
    if (opts.schema) body.format = ollamaFormatForSchema(opts.schema);

    const url = `${host}/api/chat`;
    const controller = new AbortController();
    const timer = opts.timeoutSeconds > 0
      ? setTimeout(() => controller.abort(), opts.timeoutSeconds * 1000)
      : undefined;

    let resp: Response;
    try {
      resp = await longFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timer);
      // diagnoseAndThrow always throws (Promise<never>)
      return void (await this.diagnoseAndThrow(host, err, opts.timeoutSeconds));
    }

    if (!resp.ok) {
      clearTimeout(timer);
      let respBody = '';
      try { respBody = await resp.text(); } catch { /* ignore */ }
      throw new OllamaBackendError(
        `Ollama returned HTTP ${resp.status}${respBody ? `: ${respBody.slice(0, 200)}` : ''}`,
      );
    }

    if (!resp.body) {
      clearTimeout(timer);
      throw new OllamaBackendError('Ollama returned empty response body');
    }

    try {
      let hasText = false;
      let final: Record<string, unknown> = {};
      for await (const chunk of parseNDJSONStream(resp.body, controller.signal, { onDone: (event) => { final = event; } })) {
        if (chunk.trim()) hasText = true;
        yield chunk;
      }
      assertNotTruncated(final);
      if (!hasText) {
        throw new OllamaBackendError('Ollama completed without producing output');
      }
    } catch (err: unknown) {
      if (err instanceof OllamaBackendError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      // If our timeout controller triggered the abort, report as timeout
      if (controller.signal.aborted) {
        throw new OllamaBackendError(
          `Ollama timed out after ${opts.timeoutSeconds}s`,
        );
      }
      // Parser/protocol errors (stream error, unexpected EOF) → wrap directly.
      // Transport errors → diagnose connectivity.
      if (msg.startsWith('Stream ')) {
        throw new OllamaBackendError(msg);
      }
      await this.diagnoseAndThrow(host, err, opts.timeoutSeconds);
    } finally {
      clearTimeout(timer);
    }
  }

  private async diagnoseAndThrow(
    host: string,
    originalErr: unknown,
    timeout: number,
  ): Promise<never> {
    // Abort / timeout
    if (
      originalErr instanceof DOMException ||
      (originalErr instanceof Error && originalErr.name === 'AbortError')
    ) {
      throw new OllamaBackendError(
        `Ollama timed out after ${timeout}s`,
      );
    }

    // Quick reachability probe
    const controller = new AbortController();
    const probeTimer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(`${host}/api/tags`, { signal: controller.signal });
    } catch {
      // Server not reachable at all
      throw new OllamaBackendError(
        `Ollama server not reachable at ${host}. Is Ollama running? Install: https://ollama.com/download`,
      );
    } finally {
      clearTimeout(probeTimer);
    }

    // Server is reachable but /api/chat failed
    const detail = originalErr instanceof Error ? originalErr.message : String(originalErr);
    throw new OllamaBackendError(`Ollama request failed: ${detail}`);
  }
}

function injectSchemaPrompt(prompt: string, schema: string): string {
  return `${prompt}\n\nRespond with JSON only. The response must match this JSON Schema exactly:\n${schema}`;
}

function ollamaFormatForSchema(schema: string): Record<string, unknown> | 'json' {
  try {
    const parsed = JSON.parse(schema) as unknown;
    if (isJsonObject(parsed)) return parsed;
  } catch {
    // Fall through to JSON mode so callers still get the previous best-effort behavior.
  }
  return 'json';
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const OLLAMA_BACKEND = new OllamaBackend();
registerBackend(OLLAMA_BACKEND);
