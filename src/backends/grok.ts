/**
 * Grok Build CLI backend.
 *
 * Headless `grok --prompt-file`. Batch mode uses `--output-format json`.
 * Streaming uses `--output-format streaming-json` (one ACP-derived event per
 * line). Sandbox and permission mode are separate: the sandbox limits an
 * approved call, and `dontAsk` (limited modes) or `bypassPermissions` (full
 * access) keeps the relay from sitting on an approval prompt until timeout.
 * `acceptEdits` is not used: an unmatched Bash call still prompts, which
 * hangs the relay.
 *
 * Sessions are native. `-s` / `--session-id` names a new UUID and does not
 * resume. A later call continues with `--resume <id>`. `--json-schema`
 * constrains the batch envelope. There is no native review subcommand.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import type { Readable } from 'node:stream';
import {
  BackendError,
  SpawnCliError,
  SpawnCliTimeoutError,
  registerBackend,
  spawnCli,
  type Backend,
  type BackendCapabilities,
  type BackendEvent,
  type BackendRunOptions,
  type SandboxMode,
} from './index.js';
import { ownProcessGroup, superviseChild } from './child-supervisor.js';

export class GrokBackendError extends BackendError {
  constructor(message: string) {
    super(message);
    this.name = 'GrokBackendError';
  }
}

// grok reports end_turn for a normal answer (verified on 1.0.62 and 1.0.96);
// `stop` is kept for older builds. A cut-off answer is not an answer: Grok
// documents `max_tokens` for it, and `length` is the same case under the name
// other providers use. See grokStopFailure().
const FINISHED_STOP_REASONS = new Set(['stop', 'end_turn']);
const TRUNCATED_STOP_REASONS = new Set(['max_tokens', 'length']);

/** The error for a run that did not end on a finished stop reason. */
function grokStopFailure(stopReason: unknown): GrokBackendError {
  const reason = typeof stopReason === 'string' ? stopReason : 'missing';
  if (TRUNCATED_STOP_REASONS.has(reason)) {
    return new GrokBackendError(
      `Grok stopped at its output token limit (stopReason: ${reason}), so the answer is incomplete ` +
        'and was not returned. Ask for a shorter answer or narrow the request.',
    );
  }
  return new GrokBackendError(`Grok did not return a finished answer (stopReason: ${reason}).`);
}

/**
 * Grok sets `GROK_AGENT=1` on every child it launches. `PHONE_A_FRIEND_HOST=grok`
 * is the explicit marker the skill sets, including for a caller that did not
 * arrive through Grok's shell.
 */
export function isGrokHostEnv(env: Record<string, string | undefined>): boolean {
  return env.GROK_AGENT === '1' || env.PHONE_A_FRIEND_HOST?.toLowerCase() === 'grok';
}

/**
 * The child environment for a relay. Grok's cross-session memory (on by
 * account default where `memory_v2` is enabled) saves notes from every turn
 * under `~/.grok/memory-v2/`, so relayed prompts and diffs would surface in
 * later Grok sessions, and capture makes extra model calls. `GROK_MEMORY=0`
 * turns it off for the process ("Memory is turned off for this session",
 * verified on 1.0.96) and, unlike `--no-memory`, cannot be refused as an
 * unknown flag by an older grok.
 */
export function grokChildEnv(env: Record<string, string>): Record<string, string> {
  return { ...env, GROK_MEMORY: '0' };
}

function assertNotGrokHost(env: Record<string, string>): void {
  if (!isGrokHostEnv(env)) return;
  throw new GrokBackendError(
    'Grok is already the host for this Phone-a-Friend invocation. ' +
      'Choose another friend backend such as antigravity, codex, gemini, claude, opencode, pi, ollama, or xai.',
  );
}

export function isFinishedGrokStop(reason: unknown): boolean {
  if (typeof reason !== 'string') return false;
  return FINISHED_STOP_REASONS.has(reason);
}

export interface GrokArgOptions {
  promptFile: string;
  repoPath: string;
  sandbox: SandboxMode;
  model: string | null;
  outputFormat?: 'json' | 'streaming-json';
  schema?: string | null;
  sessionId?: string | null;
  resumeSession?: boolean;
}

/**
 * Arguments for one headless run. `--fast` is intentionally absent: Grok has
 * no flag that skips project instructions, so a fast request adds nothing.
 */
export function buildGrokArgs(opts: GrokArgOptions): string[] {
  const args = [
    '--no-auto-update',
    '--output-format', opts.outputFormat ?? 'json',
    '--cwd', opts.repoPath,
    '--prompt-file', opts.promptFile,
  ];
  if (opts.model) args.push('-m', opts.model);
  if (opts.schema) args.push('--json-schema', opts.schema);
  if (opts.sessionId) {
    // --session-id creates a new UUID. Resume is a different flag.
    args.push(opts.resumeSession ? '--resume' : '--session-id', opts.sessionId);
  }

  // grok 1.0.62 lists dontAsk and bypassPermissions in `grok --help`.
  // Documented allow filters are Bash, Edit, Read, Grep, MCPTool, WebFetch,
  // and WebSearch. Edit creates files; there is no Write filter, and an
  // unknown allow name is ignored. CLI --allow merges with project rules,
  // and deny wins over allow. dontAsk still honors a project Edit allow, and
  // the read-only sandbox permits writes under /tmp and ~/.grok, so read-only
  // denies Edit as well as Bash. acceptEdits would still prompt for Bash.
  switch (opts.sandbox) {
    case 'read-only':
      args.push(
        '--sandbox', 'read-only',
        '--permission-mode', 'dontAsk',
        '--allow', 'Read',
        '--allow', 'Grep',
        '--deny', 'Bash',
        '--deny', 'Edit',
      );
      break;
    case 'workspace-write':
      args.push(
        '--sandbox', 'workspace',
        '--permission-mode', 'dontAsk',
        '--allow', 'Read',
        '--allow', 'Grep',
        '--allow', 'Edit',
        '--deny', 'Bash',
      );
      break;
    case 'danger-full-access':
      args.push('--sandbox', 'off', '--permission-mode', 'bypassPermissions');
      break;
  }
  return args;
}

export interface GrokParsedResult {
  text: string;
  sessionId: string | null;
}

/**
 * The schema answer of an envelope, as JSON text.
 *
 * Grok 1.0.116 sets both `structured_output` and `structuredOutput` on every
 * schema run, as parsed values: an object schema gives an object, a string
 * schema the bare string (verified live). So the value is always serialized,
 * and an envelope with neither key is not an answer. When no answer fits the
 * schema, Grok omits `structured_output`, sets `structuredOutput: null` and
 * `structuredOutputError`, and still exits 0 (Grok's headless docs);
 * `structuredOutputError` is checked by the caller before this runs. A
 * `structured_output` that is present and null is a value: a schema may allow
 * a null root.
 */
function structuredText(record: Record<string, unknown>): string {
  if (Object.hasOwn(record, 'structured_output')) return JSON.stringify(record.structured_output);
  const value = record.structuredOutput;
  if (value === null || value === undefined) {
    throw new GrokBackendError('Grok did not produce structured output (structured_output is missing).');
  }
  return JSON.stringify(value);
}

const GROK_ERROR_DETAIL_CHARS = 500;

/**
 * The reason an `is_error: true` envelope gives, bounded, or null when it
 * gives none. A hook stop puts its message in `error` and a schema failure
 * lists its reason in `errors` (Grok's headless docs). `result` is documented
 * as the same text as `text`, the partial answer of a run that ended early, so
 * it counts only when it says something else.
 */
function grokEnvelopeErrorDetail(record: Record<string, unknown>): string | null {
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  const errors = Array.isArray(record.errors) ? record.errors : [];
  const candidates = [record.error, ...errors, record.structuredOutputError, record.message];
  if (typeof record.result === 'string' && record.result.trim() !== text) candidates.push(record.result);
  const detail = candidates
    .find((value): value is string => typeof value === 'string' && value.trim() !== '')
    ?.trim();
  if (!detail) return null;
  return detail.length > GROK_ERROR_DETAIL_CHARS ? `${detail.slice(0, GROK_ERROR_DETAIL_CHARS)}…` : detail;
}

/**
 * Pull the answer out of Grok's `--output-format json` envelope.
 * Exit 0 is not success: only a finished stop reason with text is an answer.
 * With `--json-schema`, the schema value is the answer and the text is never used.
 */
export function parseGrokEnvelope(stdout: string, opts: { schema?: boolean } = {}): GrokParsedResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new GrokBackendError('Grok returned output that is not JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GrokBackendError('Grok returned JSON that is not a result object.');
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === 'error') {
    const message = typeof record.message === 'string' && record.message.trim() !== ''
      ? record.message.trim()
      : 'Grok returned an error envelope.';
    throw new GrokBackendError(`Grok returned an error: ${message}`);
  }
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim() !== ''
    ? record.sessionId
    : null;
  // The cause first: the output token limit (a cut-off schema answer reports a
  // schema error too), then the schema failure Grok names, then any error the
  // envelope explains (1.0.96 and later carry `is_error`, and a failed run can
  // exit 0 with a finished stop reason), then an unfinished stop reason, and
  // only then a missing schema value, so an upstream error or an unfinished
  // run is never reported as "structured output is missing".
  if (TRUNCATED_STOP_REASONS.has(record.stopReason as string)) throw grokStopFailure(record.stopReason);
  const schemaError = typeof record.structuredOutputError === 'string' ? record.structuredOutputError.trim() : '';
  if (opts.schema && schemaError) throw new GrokBackendError(`Grok did not produce structured output: ${schemaError}`);
  const errorDetail = record.is_error === true ? grokEnvelopeErrorDetail(record) : null;
  if (errorDetail) throw new GrokBackendError(`Grok reported an error: ${errorDetail}`);
  if (!isFinishedGrokStop(record.stopReason)) throw grokStopFailure(record.stopReason);
  if (record.is_error === true) throw new GrokBackendError('Grok reported an error without a reason.');
  const text = opts.schema ? structuredText(record) : record.text;
  if (typeof text === 'string' && text.trim() !== '') return { text, sessionId };
  throw grokStopFailure(record.stopReason);
}

export function parseGrokResult(stdout: string): string {
  return parseGrokEnvelope(stdout).text;
}

export interface GrokStreamPiece {
  text: string;
  activity: string | null;
  sessionId: string | null;
  finished: boolean;
  stopReason: string | null;
  error: string | null;
}

function textFromAcpUpdate(record: Record<string, unknown>): string {
  const params = record.params;
  if (!params || typeof params !== 'object') return '';
  const update = (params as Record<string, unknown>).update;
  if (!update || typeof update !== 'object') return '';
  const body = update as Record<string, unknown>;
  if (body.sessionUpdate !== 'agent_message_chunk') return '';
  const content = body.content;
  if (!content || typeof content !== 'object') return '';
  const chunk = content as Record<string, unknown>;
  return chunk.type === 'text' && typeof chunk.text === 'string' ? chunk.text : '';
}

/**
 * One `streaming-json` line. `text` events are answer chunks. Thoughts are
 * dropped. A raw ACP `session/update` line is accepted too, in case the
 * projector is not applied. Unknown types are ignored.
 */
export function interpretGrokStreamLine(line: string): GrokStreamPiece {
  const empty: GrokStreamPiece = {
    text: '',
    activity: null,
    sessionId: null,
    finished: false,
    stopReason: null,
    error: null,
  };
  const trimmed = line.trim();
  if (!trimmed) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const record = parsed as Record<string, unknown>;

  if (typeof record.type !== 'string') {
    return { ...empty, text: textFromAcpUpdate(record) };
  }

  if (record.type === 'error') {
    const message = typeof record.message === 'string' && record.message.trim() !== ''
      ? record.message.trim()
      : 'Grok returned an error envelope.';
    return { ...empty, error: `Grok returned an error: ${message}` };
  }
  if (record.type === 'text' && typeof record.data === 'string') {
    return { ...empty, text: record.data };
  }
  if (record.type === 'tool_call') {
    const name = typeof record.toolName === 'string' && record.toolName.trim() !== ''
      ? record.toolName.trim()
      : 'tool';
    return { ...empty, activity: `Running: ${name}` };
  }
  if (record.type === 'end') {
    return {
      ...empty,
      finished: true,
      stopReason: typeof record.stopReason === 'string' ? record.stopReason : null,
      sessionId: typeof record.sessionId === 'string' && record.sessionId.trim() !== ''
        ? record.sessionId
        : null,
    };
  }
  return empty;
}

function canonicalRepoPath(repoPath: string): string {
  try {
    return realpathSync(resolvePath(repoPath));
  } catch (err) {
    throw new GrokBackendError(
      `Repository path cannot be resolved: ${repoPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function writePromptFile(prompt: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'paf-grok-'));
  const file = join(dir, 'prompt.txt');
  try {
    writeFileSync(file, prompt, 'utf8');
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { dir, file };
}

function grokFailureText(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      return parsed.message.trim().slice(0, 500);
    }
  } catch {
    // Non-JSON stdout is still the best failure detail Grok left us.
  }
  return trimmed.slice(0, 500);
}

function toGrokError(err: unknown, timeoutSeconds: number): GrokBackendError {
  if (err instanceof GrokBackendError) return err;
  if (err instanceof SpawnCliTimeoutError) {
    return new GrokBackendError(`Grok timed out after ${timeoutSeconds}s`);
  }
  if (err instanceof SpawnCliError) {
    const detail = err.stderr.trim() || grokFailureText(err.stdout) || err.message;
    return new GrokBackendError(
      `Grok exited with code ${err.exitCode ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
    );
  }
  if (err instanceof BackendError) return new GrokBackendError(err.message);
  return new GrokBackendError(err instanceof Error ? err.message : String(err));
}

function grokRunArgs(opts: BackendRunOptions, promptFile: string, repoCwd: string, outputFormat: 'json' | 'streaming-json'): string[] {
  return buildGrokArgs({
    promptFile,
    repoPath: repoCwd,
    sandbox: opts.sandbox,
    model: opts.model,
    outputFormat,
    schema: outputFormat === 'json' ? opts.schema : null,
    sessionId: opts.sessionId,
    resumeSession: opts.resumeSession,
  });
}

export class GrokBackend implements Backend {
  readonly name = 'grok';
  readonly localFileAccess = true;
  readonly allowedSandboxes: ReadonlySet<SandboxMode> = new Set<SandboxMode>([
    'read-only',
    'workspace-write',
    'danger-full-access',
  ]);
  readonly capabilities: BackendCapabilities = {
    resumeStrategy: 'native-session',
    requiresClientSessionId: true,
  };

  async run(opts: BackendRunOptions): Promise<string> {
    assertNotGrokHost(opts.env);

    const repoCwd = canonicalRepoPath(opts.repoPath);
    const promptFile = writePromptFile(opts.prompt);
    try {
      const result = await spawnCli('grok', grokRunArgs(opts, promptFile.file, repoCwd, 'json'), {
        timeoutMs: opts.timeoutSeconds * 1000,
        env: grokChildEnv(opts.env),
        cwd: repoCwd,
        label: 'grok',
      });
      const parsed = parseGrokEnvelope(result.stdout, { schema: Boolean(opts.schema) });
      const sessionId = parsed.sessionId ?? opts.sessionId ?? null;
      if (sessionId) opts.onSessionCreated?.(sessionId);
      return parsed.text;
    } catch (err: unknown) {
      throw toGrokError(err, opts.timeoutSeconds);
    } finally {
      rmSync(promptFile.dir, { recursive: true, force: true });
    }
  }

  async *runStream(opts: BackendRunOptions): AsyncGenerator<string> {
    assertNotGrokHost(opts.env);
    if (opts.schema) {
      throw new GrokBackendError(
        'Grok structured output uses batch JSON. Do not combine --schema or --verdict-json with streaming.',
      );
    }

    const repoCwd = canonicalRepoPath(opts.repoPath);
    const promptFile = writePromptFile(opts.prompt);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('grok', grokRunArgs(opts, promptFile.file, repoCwd, 'streaming-json'), {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: repoCwd,
        env: grokChildEnv(opts.env),
        ...ownProcessGroup(),
      });
    } catch (err) {
      rmSync(promptFile.dir, { recursive: true, force: true });
      throw toGrokError(err, opts.timeoutSeconds);
    }
    // Preserve multi-byte characters split across stdout chunks.
    child.stdout?.setEncoding('utf8');

    const supervisor = superviseChild(child, { timeoutMs: opts.timeoutSeconds * 1000 });
    const onStdoutError = (): void => { supervisor.terminate(); };
    process.stdout.on('error', onStdoutError);

    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    let buffer = '';
    let hasText = false;
    let finished = false;
    let sessionId: string | null = opts.sessionId ?? null;
    let streamError: unknown = null;

    const take = (piece: GrokStreamPiece): string => {
      if (piece.error) throw new GrokBackendError(piece.error);
      if (piece.activity && opts.onEvent) {
        const event: BackendEvent = { type: 'activity', message: piece.activity };
        opts.onEvent(event);
      }
      if (piece.sessionId) sessionId = piece.sessionId;
      if (piece.finished) {
        finished = true;
        if (!isFinishedGrokStop(piece.stopReason)) throw grokStopFailure(piece.stopReason);
      }
      return piece.text;
    };

    try {
      try {
        for await (const chunk of child.stdout as Readable) {
          buffer += typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const text = take(interpretGrokStreamLine(line));
            if (text) {
              hasText ||= text.trim() !== '';
              yield text;
            }
          }
        }
        if (buffer.trim()) {
          const text = take(interpretGrokStreamLine(buffer));
          if (text) {
            hasText ||= text.trim() !== '';
            yield text;
          }
        }
      } catch (err: unknown) {
        streamError = err;
        supervisor.terminate();
      }

      const { code, signal, spawnError } = await supervisor.exit;
      const stderr = Buffer.concat(stderrChunks).toString().trim();
      if (supervisor.timedOut) throw new GrokBackendError(`Grok timed out after ${opts.timeoutSeconds}s`);
      if (spawnError) throw spawnError;
      if (supervisor.interruptedBy) throw new GrokBackendError(`Grok interrupted by ${supervisor.interruptedBy}`);
      if (streamError) throw streamError;
      if (signal) throw new GrokBackendError(`Grok killed by signal ${signal}`);
      if (code !== 0) {
        throw new GrokBackendError(`Grok exited with code ${code}${stderr ? `: ${stderr}` : ''}`);
      }
      if (!finished) throw new GrokBackendError('Grok did not return a finished answer (stopReason: missing).');
      if (!hasText) throw new GrokBackendError('Grok did not return a finished answer (stopReason: missing).');
      if (sessionId) opts.onSessionCreated?.(sessionId);
    } catch (err: unknown) {
      throw toGrokError(err, opts.timeoutSeconds);
    } finally {
      process.stdout.removeListener('error', onStdoutError);
      if (!supervisor.ended) {
        supervisor.terminate();
        await supervisor.exit;
      }
      rmSync(promptFile.dir, { recursive: true, force: true });
    }
  }
}

export const GROK_BACKEND = new GrokBackend();
registerBackend(GROK_BACKEND);
