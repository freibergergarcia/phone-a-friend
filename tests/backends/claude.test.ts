/**
 * Tests for ClaudeBackend — subprocess backend using the `claude` CLI.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { SandboxMode } from '../../src/backends/index.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { mockExecFileSync, mockSpawn } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
  mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: mockExecFileSync, spawn: mockSpawn };
});

import {
  CLAUDE_BACKEND,
  ClaudeBackendError,
  ClaudeAuthError,
  claudePeerName,
  defaultClaudeRemediation,
  isClaudeAuthError,
  extractClaudeSchemaOutput,
  isClaudeTurnLimit,
  supportsClaudePeerMessaging,
} from '../../src/backends/claude.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeOpts(overrides: Record<string, unknown> = {}) {
  return {
    prompt: 'Review this code',
    repoPath: '/tmp/repo',
    timeoutSeconds: 60,
    sandbox: 'read-only' as SandboxMode,
    model: null as string | null,
    env: {} as Record<string, string>,
    ...overrides,
  };
}

function mockClaudeVersion(version: string): void {
  mockExecFileSync.mockImplementation((command: string) => {
    if (command === 'which') return '/usr/local/bin/claude';
    if (command === 'claude') return `${version} (Claude Code)`;
    return '';
  });
}

/** Create a mock child process for spawn() */
function mockChildProcess(
  stdout: string,
  exitCode = 0,
  opts?: { stderr?: string; signal?: string },
) {
  const stdoutStream = Readable.from([Buffer.from(stdout)]);
  const stderrStream = Readable.from(opts?.stderr ? [Buffer.from(opts.stderr)] : []);
  const child = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: Readable;
    killed: boolean;
    exitCode: number | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = stdoutStream;
  child.stderr = stderrStream;
  child.killed = false;
  child.exitCode = null;
  child.kill = vi.fn(() => { child.killed = true; });

  // Emit close after stdout ends
  stdoutStream.on('end', () => {
    const sig = opts?.signal ?? null;
    child.exitCode = sig ? null : exitCode;
    process.nextTick(() => child.emit('close', sig ? null : exitCode, sig));
  });

  return child;
}

/** Create a mock child that never completes (for timeout tests) */
function mockHangingChild() {
  const stdoutStream = new Readable({ read() {} });
  const stderrStream = new Readable({ read() {} });
  const child = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: Readable;
    killed: boolean;
    exitCode: number | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = stdoutStream;
  child.stderr = stderrStream;
  child.killed = false;
  child.exitCode = null;
  child.kill = vi.fn(() => {
    child.killed = true;
    // Simulate OS behavior: end streams and emit close on kill
    stdoutStream.push(null);
    stderrStream.push(null);
    process.nextTick(() => child.emit('close', null, 'SIGTERM'));
  });

  return child;
}

// ---------------------------------------------------------------------------
// Tests — run()
// ---------------------------------------------------------------------------

describe('ClaudeBackend', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
    mockSpawn.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has correct name and allowed sandboxes', () => {
    expect(CLAUDE_BACKEND.name).toBe('claude');
    expect(CLAUDE_BACKEND.localFileAccess).toBe(true);
    expect(CLAUDE_BACKEND.allowedSandboxes.has('read-only')).toBe(true);
    expect(CLAUDE_BACKEND.allowedSandboxes.has('workspace-write')).toBe(true);
    expect(CLAUDE_BACKEND.allowedSandboxes.has('danger-full-access')).toBe(true);
  });

  it('detects the Claude peer-messaging version boundary', () => {
    expect(supportsClaudePeerMessaging('2.1.223 (Claude Code)')).toBe(false);
    expect(supportsClaudePeerMessaging('2.1.224 (Claude Code)')).toBe(true);
    expect(supportsClaudePeerMessaging('2.2.0')).toBe(true);
    expect(supportsClaudePeerMessaging('not-a-version')).toBe(false);
  });

  it('builds stable peer names from PaF labels and session IDs', () => {
    expect(claudePeerName('auth review')).toBe('paf-auth-review');
    expect(claudePeerName('paf-claude-review-a3f2')).toBe('paf-claude-review-a3f2');
    expect(claudePeerName(null, '019dd45f-1234')).toBe('paf-019dd45f');
    expect(claudePeerName()).toBe('paf-relay');
  });

  it('exposes native peer messaging through the read-only tool policy', async () => {
    mockClaudeVersion('2.1.224');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({
      peerMessaging: 'native',
      sessionLabel: 'auth-review',
    }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--tools') + 1]).toBe(
      'Read,Grep,Glob,LS,WebFetch,WebSearch,ListAgents,SendMessage',
    );
    expect(args[args.indexOf('--allowedTools') + 1]).toContain('ListAgents,SendMessage');
    expect(args[args.indexOf('--name') + 1]).toBe('paf-auth-review');
    expect(args).not.toContain('--settings');
  });

  it('accepts inbound peer messages unattended when configured', async () => {
    mockClaudeVersion('2.1.226');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({
      peerMessaging: 'accept',
      sessionLabel: 'migration',
    }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--settings') + 1]).toBe('{"crossSessionInbound":"accept"}');
    expect(args[args.indexOf('--name') + 1]).toBe('paf-migration');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Task');
  });

  it('refuses inbound and outbound peer messaging when configured', async () => {
    mockClaudeVersion('2.1.226');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ peerMessaging: 'refuse' }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--settings') + 1]).toBe('{"crossSessionInbound":"refuse"}');
    expect(args[args.indexOf('--tools') + 1]).not.toContain('ListAgents');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Task,SendMessage,ListAgents');
    expect(args).not.toContain('--name');
  });

  describe('when the version cannot be read', () => {
    function mockVersionProbe(probe: () => string): void {
      mockExecFileSync.mockImplementation((command: string) => {
        if (command === 'which') return '/usr/local/bin/claude';
        if (command === 'claude') return probe();
        return '';
      });
    }
    const timedOut = () => {
      throw Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' });
    };
    const crashed = () => {
      throw Object.assign(new Error('Command failed: claude --version'), { status: 1 });
    };

    it.each(['accept', 'refuse'])('fails %s mode before any model request, naming the real cause', async (peerMessaging) => {
      mockVersionProbe(timedOut);
      const error = await CLAUDE_BACKEND.run(makeOpts({ peerMessaging })).catch(err => err);
      expect(error).toBeInstanceOf(ClaudeBackendError);
      expect(error.message).toContain('did not finish within 3s');
      expect(error.message).toContain(`--peer-messaging ${peerMessaging}`);
      expect(error.message).not.toContain('requires Claude Code');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it.each([
      ['fails', crashed, 'failed'],
      ['prints no version', () => 'not-a-version', 'printed no version'],
    ])('reports a probe that %s', async (_name, probe, expected) => {
      mockVersionProbe(probe);
      const error = await CLAUDE_BACKEND.run(makeOpts({ peerMessaging: 'accept' })).catch(err => err);
      expect(error.message).toContain(expected);
      expect(error.message).not.toContain('requires Claude Code');
    });

    it.each([undefined, 'native'])('warns and continues without peer tools in native mode (%s)', async (peerMessaging) => {
      mockVersionProbe(timedOut);
      mockSpawn.mockReturnValue(mockChildProcess('ok', 0));
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await expect(CLAUDE_BACKEND.run(makeOpts({ peerMessaging }))).resolves.toBe('ok');
        const written = stderr.mock.calls.map(call => String(call[0])).join('');
        expect(written).toContain('did not finish within 3s');
        expect(written).toContain('without peer messaging');
      } finally {
        stderr.mockRestore();
      }
      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args[args.indexOf('--tools') + 1]).not.toContain('ListAgents');
      expect(args).not.toContain('--name');
    });

    it('stays silent in native mode on a readable older version', async () => {
      mockClaudeVersion('2.1.223');
      mockSpawn.mockReturnValue(mockChildProcess('ok', 0));
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await CLAUDE_BACKEND.run(makeOpts());
        expect(stderr).not.toHaveBeenCalled();
      } finally {
        stderr.mockRestore();
      }
    });
  });

  it('rejects accept mode on Claude versions without peer messaging', async () => {
    mockClaudeVersion('2.1.223');

    await expect(
      CLAUDE_BACKEND.run(makeOpts({ peerMessaging: 'accept' })),
    ).rejects.toThrow(/requires Claude Code v2\.1\.224/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('builds correct args for read-only sandbox', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('Claude feedback', 0));

    const result = await CLAUDE_BACKEND.run(makeOpts());

    expect(result).toBe('Claude feedback');

    const spawnCall = mockSpawn.mock.calls[0];
    expect(spawnCall[0]).toBe('claude');
    const args = spawnCall[1] as string[];
    const spawnOpts = spawnCall[2] as Record<string, unknown>;

    // Print mode
    expect(args[0]).toBe('-p');
    expect(args[1]).toBe('Review this code');

    // Repo access
    expect(args).toContain('--add-dir');
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp/repo');

    // Output format
    expect(args).toContain('--output-format');
    expect(args[args.indexOf('--output-format') + 1]).toBe('text');

    // Tools (read-only)
    expect(args).toContain('--tools');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,LS,WebFetch,WebSearch');

    // AllowedTools (auto-approve, same as tools)
    expect(args).toContain('--allowedTools');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,LS,WebFetch,WebSearch');

    // Depth guard
    expect(args).toContain('--disable-slash-commands');
    expect(args).toContain('--disallowedTools');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Task');

    // Ephemeral
    expect(args).toContain('--no-session-persistence');

    // No turn limit unless CLAUDE_MAX_TURNS asks for one
    expect(args).not.toContain('--max-turns');

    // cwd set to repo path
    expect(spawnOpts.cwd).toBe('/tmp/repo');

    // No --dangerously-skip-permissions
    expect(args).not.toContain('--dangerously-skip-permissions');
  });

  it('builds correct args for workspace-write sandbox', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ sandbox: 'workspace-write' }));

    const args = mockSpawn.mock.calls[0][1] as string[];

    expect(args).toContain('--tools');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,LS,Edit,Write,WebFetch,WebSearch');
    expect(args).toContain('--allowedTools');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,LS,Edit,Write,WebFetch,WebSearch');

    // No Bash in workspace-write
    expect(args[args.indexOf('--tools') + 1]).not.toContain('Bash');
    expect(args).not.toContain('--dangerously-skip-permissions');
  });

  it('uses --dangerously-skip-permissions for danger-full-access', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ sandbox: 'danger-full-access' }));

    const args = mockSpawn.mock.calls[0][1] as string[];

    expect(args).toContain('--dangerously-skip-permissions');
    // Should NOT have --tools or --allowedTools
    expect(args).not.toContain('--tools');
    expect(args).not.toContain('--allowedTools');
  });

  it('passes --model when model is provided', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('opus feedback', 0));

    await CLAUDE_BACKEND.run(makeOpts({ model: 'opus' }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    const modelIdx = args.indexOf('--model');
    expect(modelIdx).toBeGreaterThan(-1);
    expect(args[modelIdx + 1]).toBe('opus');
  });

  it('passes --json-schema and json output format when schema is provided', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('{"ok":true}', 0));

    await CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).toContain('--output-format');
    expect(args[args.indexOf('--output-format') + 1]).toBe('json');
    expect(args).toContain('--json-schema');
    expect(args[args.indexOf('--json-schema') + 1]).toBe('{"type":"object"}');
  });

  it('schema mode: extracts structured_output object from the result envelope', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    // Claude `--output-format json --json-schema` returns the full result
    // envelope; the schema payload lives under .structured_output.
    const envelope = JSON.stringify({
      type: 'result',
      subtype: 'success',
      result: 'here you go',
      structured_output: { ok: true },
    });
    mockSpawn.mockReturnValue(mockChildProcess(envelope, 0));

    const result = await CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }));

    // Caller must get the clean schema object, not the wrapper.
    expect(JSON.parse(result)).toEqual({ ok: true });
    expect(JSON.parse(result).structured_output).toBeUndefined();
  });

  it('schema mode: extracts array-valued structured_output (non-object root)', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    const envelope = JSON.stringify({
      type: 'result',
      structured_output: [1, 2, 3],
    });
    mockSpawn.mockReturnValue(mockChildProcess(envelope, 0));

    const result = await CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"array"}' }));

    expect(JSON.parse(result)).toEqual([1, 2, 3]);
  });

  it('schema mode: extracts primitive structured_output (string root)', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    const envelope = JSON.stringify({
      type: 'result',
      structured_output: 'hello',
    });
    mockSpawn.mockReturnValue(mockChildProcess(envelope, 0));

    const result = await CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"string"}' }));

    expect(JSON.parse(result)).toBe('hello');
  });

  it('schema mode: fails when a result envelope has no structured_output, naming its result text', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    // Returning the envelope made the wrapper look like the answer.
    const raw = JSON.stringify({ type: 'result', subtype: 'success', result: 'plain text' });
    mockSpawn.mockReturnValue(mockChildProcess(raw, 0));

    await expect(CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' })))
      .rejects.toThrow(/no structured_output for the requested schema.*plain text/);
  });

  it('schema mode: fails on is_error even when subtype is success', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    // Headless docs: an API error ends the run with is_error true and subtype "success".
    const raw = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 Overloaded' });
    mockSpawn.mockReturnValue(mockChildProcess(raw, 0));

    await expect(CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' })))
      .rejects.toThrow('claude reported an error: API Error: 529 Overloaded');
  });

  // `"verbose": true` in the user's settings: the transcript, not the envelope (2.1.354).
  describe('schema mode with a verbose transcript', () => {
    const transcript = (...tail: unknown[]) => JSON.stringify([
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'assistant', message: { content: [] } },
      ...tail,
    ]);

    it('returns the structured_output of the result event', () => {
      expect(extractClaudeSchemaOutput(transcript({ type: 'result', subtype: 'success', structured_output: { ok: true } })))
        .toBe('{"ok":true}');
    });

    it('fails on an is_error result, a result without structured_output, and no result at all', () => {
      expect(() => extractClaudeSchemaOutput(transcript({ type: 'result', is_error: true, result: 'boom' })))
        .toThrow('claude reported an error: boom');
      expect(() => extractClaudeSchemaOutput(transcript({ type: 'result', result: 'plain text' })))
        .toThrow(/no structured_output for the requested schema.*plain text/);
      expect(() => extractClaudeSchemaOutput(transcript())).toThrow(/ended without a result/);
    });

    it('leaves an array that is not a transcript unchanged', () => {
      for (const raw of ['[1,2,3]', '[]', '[null]']) expect(extractClaudeSchemaOutput(raw)).toBe(raw);
    });
  });

  it('schema mode: is_error wins over a structured_output that is present', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    const raw = JSON.stringify({ type: 'result', is_error: true, result: 'boom', structured_output: { ok: true } });
    mockSpawn.mockReturnValue(mockChildProcess(raw, 0));

    await expect(CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }))).rejects.toThrow(/reported an error: boom/);
  });

  it('schema mode: does not treat is_error in JSON that is not a result envelope as a failure', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    const raw = JSON.stringify({ is_error: true, detail: 'a caller value' });
    mockSpawn.mockReturnValue(mockChildProcess(raw, 0));

    await expect(CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }))).resolves.toBe(raw);
  });

  it('schema mode: returns JSON that is not a result envelope as it is', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    const raw = JSON.stringify({ ok: true });
    mockSpawn.mockReturnValue(mockChildProcess(raw, 0));

    await expect(CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }))).resolves.toBe(raw);
  });

  it('schema mode: falls back to raw stdout when stdout is not valid JSON', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('not json at all', 0));

    const result = await CLAUDE_BACKEND.run(makeOpts({ schema: '{"type":"object"}' }));

    expect(result).toBe('not json at all');
  });

  it('non-schema mode: returns stdout verbatim (no envelope extraction)', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    // A plain-text run that happens to contain JSON-looking text must not be
    // unwrapped — only schema mode parses the envelope.
    mockSpawn.mockReturnValue(mockChildProcess('{"structured_output":{"ok":true}}', 0));

    const result = await CLAUDE_BACKEND.run(makeOpts());

    expect(result).toBe('{"structured_output":{"ok":true}}');
  });

  it('does not pass --bare when fast mode is enabled', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ fast: true }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).not.toContain('--bare');
  });

  it('starts a persisted session with --session-id and without --no-session-persistence', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({
      sessionId: 'uuid-1',
      persistSession: true,
    }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe('uuid-1');
    expect(args).not.toContain('--no-session-persistence');
  });

  it('resumes a persisted session with -r', async () => {
    mockClaudeVersion('2.1.226');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({
      sessionId: 'uuid-1',
      persistSession: true,
      resumeSession: true,
      peerMessaging: 'accept',
      sessionLabel: 'codex-review',
    }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).toContain('-r');
    expect(args[args.indexOf('-r') + 1]).toBe('uuid-1');
    expect(args).not.toContain('--add-dir');
    expect(args[args.indexOf('--settings') + 1]).toBe('{"crossSessionInbound":"accept"}');
    expect(args[args.indexOf('--name') + 1]).toBe('paf-codex-review');
  });

  it('does not pass --model when model is null', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ model: null }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).not.toContain('--model');
  });

  it('passes CLAUDE_MAX_TURNS from env', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ env: { CLAUDE_MAX_TURNS: '5' } }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--max-turns') + 1]).toBe('5');
  });

  it('passes CLAUDE_MAX_BUDGET from env', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({ env: { CLAUDE_MAX_BUDGET: '3.50' } }));

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).toContain('--max-budget-usd');
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('3.50');
  });

  it('throws ClaudeBackendError when claude not found in PATH', async () => {
    mockExecFileSync.mockImplementation((cmd: string) => {
      if (cmd === 'which') throw new Error('not found');
      return '';
    });

    await expect(
      CLAUDE_BACKEND.run(makeOpts()),
    ).rejects.toThrow(/claude CLI not found/);
  });

  it('throws on timeout', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockHangingChild());

    await expect(
      CLAUDE_BACKEND.run(makeOpts({ timeoutSeconds: 0.01 })),
    ).rejects.toThrow(/timed out/);
  });

  it('throws on non-zero exit code with stderr', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('', 1, { stderr: 'API error: rate limited' }));

    await expect(
      CLAUDE_BACKEND.run(makeOpts()),
    ).rejects.toThrow('API error: rate limited');
  });

  // What Claude Code 2.1.322 printed at `--max-turns 1`, in each output format
  // (exit 1 every time). Ids and cost fields are left out of the envelope.
  const TURN_LIMIT_TEXT_STDOUT = 'Error: Reached max turns (1)';
  const TURN_LIMIT_STDERR =
    'Warning: this sign-in may have ended between 2026-11-08 and 2026-11-11. ' +
    'If requests are refused, run claude auth login, or use claude setup-token for unattended jobs.';
  const TURN_LIMIT_RESULT = {
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    stop_reason: 'tool_use',
    terminal_reason: 'max_turns',
    num_turns: 2,
    errors: ['Reached maximum number of turns (1)'],
  };

  describe('turn limit', () => {
    it('recognizes the text and JSON forms, and nothing else', () => {
      expect(isClaudeTurnLimit(TURN_LIMIT_TEXT_STDOUT)).toBe(true);
      expect(isClaudeTurnLimit(JSON.stringify(TURN_LIMIT_RESULT))).toBe(true);
      expect(isClaudeTurnLimit(JSON.stringify([{ type: 'system' }, TURN_LIMIT_RESULT]))).toBe(true);
      expect(isClaudeTurnLimit(JSON.stringify([{ type: 'system' }]))).toBe(false);
      expect(isClaudeTurnLimit('')).toBe(false);
      expect(isClaudeTurnLimit('The log says "Error: Reached max turns (3)" on line 4.')).toBe(false);
      expect(isClaudeTurnLimit(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }))).toBe(false);
      expect(isClaudeTurnLimit(JSON.stringify({ type: 'result', subtype: 'error_during_execution' }))).toBe(false);
    });

    it('names the limit instead of the unrelated stderr warning (text output)', async () => {
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(mockChildProcess(TURN_LIMIT_TEXT_STDOUT, 1, { stderr: TURN_LIMIT_STDERR }));

      const err = await CLAUDE_BACKEND.run(makeOpts({ env: { CLAUDE_MAX_TURNS: '1' } })).catch((e) => e);

      expect(err).toBeInstanceOf(ClaudeBackendError);
      expect(err).not.toBeInstanceOf(ClaudeAuthError);
      expect(err.message).toContain('turn limit (1 turn)');
      expect(err.message).toContain('CLAUDE_MAX_TURNS');
      expect(err.message).not.toContain('sign-in');
    });

    it('does not blame CLAUDE_MAX_TURNS when PaF passed no limit', async () => {
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(mockChildProcess(TURN_LIMIT_TEXT_STDOUT, 1, { stderr: TURN_LIMIT_STDERR }));

      const err = await CLAUDE_BACKEND.run(makeOpts()).catch((e) => e);

      expect(err).toBeInstanceOf(ClaudeBackendError);
      expect(err.message).toContain('turn limit');
      expect(err.message).toContain('PaF set none');
      expect(err.message).not.toContain('sign-in');
    });

    it.each([['unset', {}], ['empty', { CLAUDE_MAX_TURNS: '' }], ['blank', { CLAUDE_MAX_TURNS: '  ' }]])(
      'passes no --max-turns when CLAUDE_MAX_TURNS is %s, on the batch and the stream path',
      async (_name, env) => {
        mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
        mockSpawn.mockReturnValue(mockChildProcess('ok', 0));
        await CLAUDE_BACKEND.run(makeOpts({ env }));
        expect(mockSpawn.mock.calls[0][1]).not.toContain('--max-turns');

        mockSpawn.mockReset();
        mockSpawn.mockReturnValue(mockChildProcess(JSON.stringify({ type: 'result', result: 'ok' }) + '\n', 0));
        for await (const _ of CLAUDE_BACKEND.runStream!(makeOpts({ env }))) { /* drain */ }
        expect(mockSpawn.mock.calls[0][1]).not.toContain('--max-turns');
      },
    );

    it('names the limit for schema runs (JSON envelope) with the configured value', async () => {
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(mockChildProcess(JSON.stringify(TURN_LIMIT_RESULT), 1, { stderr: TURN_LIMIT_STDERR }));

      const err = await CLAUDE_BACKEND.run(makeOpts({
        schema: '{"type":"object"}',
        env: { CLAUDE_MAX_TURNS: '3' },
      })).catch((e) => e);

      expect(err).toBeInstanceOf(ClaudeBackendError);
      expect(err.message).toContain('turn limit (3 turns)');
    });

    it('names the limit when streaming', async () => {
      const lines = [
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me read it.' } } }),
        JSON.stringify(TURN_LIMIT_RESULT),
        '',
      ].join('\n');
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(mockChildProcess(lines, 1, { stderr: TURN_LIMIT_STDERR }));

      const chunks: string[] = [];
      const err = await (async () => {
        for await (const chunk of CLAUDE_BACKEND.runStream!(makeOpts({ env: { CLAUDE_MAX_TURNS: '10' } }))) chunks.push(chunk);
      })().catch((e) => e);

      expect(chunks.join('')).toBe('Let me read it.');
      expect(err).toBeInstanceOf(ClaudeBackendError);
      expect(err.message).toContain('turn limit (10 turns)');
      expect(err.message).not.toContain('sign-in');
    });

    it('keeps the stderr message for any other failed result', async () => {
      const lines = [JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true }), ''].join('\n');
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(mockChildProcess(lines, 1, { stderr: 'API error: rate limited' }));

      const gen = CLAUDE_BACKEND.runStream!(makeOpts());
      await expect(async () => {
        for await (const _ of gen) { /* consume */ }
      }).rejects.toThrow('API error: rate limited');
    });
  });

  it('strips CLAUDECODE and CLAUDE_CODE_SESSION from subprocess env', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('ok', 0));

    await CLAUDE_BACKEND.run(makeOpts({
      env: {
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION: 'abc-123',
        PATH: '/usr/bin',
        HOME: '/home/user',
      },
    }));

    const spawnEnv = (mockSpawn.mock.calls[0][2] as Record<string, unknown>).env as Record<string, string>;
    expect(spawnEnv).not.toHaveProperty('CLAUDECODE');
    expect(spawnEnv).not.toHaveProperty('CLAUDE_CODE_SESSION');
    expect(spawnEnv).toHaveProperty('PATH', '/usr/bin');
    expect(spawnEnv).toHaveProperty('HOME', '/home/user');
  });

  it('strips nested-session env vars in runStream()', async () => {
    const lines = [
      JSON.stringify({ type: 'result', result: 'ok' }),
      '',
    ].join('\n');

    const child = mockChildProcess(lines, 0);
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(child);

    for await (const _ of CLAUDE_BACKEND.runStream!(makeOpts({
      env: {
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION: 'xyz',
        PATH: '/usr/bin',
      },
    }))) {
      // consume
    }

    const spawnCall = mockSpawn.mock.calls[0];
    const spawnEnv = (spawnCall[2] as Record<string, unknown>).env as Record<string, string>;
    expect(spawnEnv).not.toHaveProperty('CLAUDECODE');
    expect(spawnEnv).not.toHaveProperty('CLAUDE_CODE_SESSION');
    expect(spawnEnv).toHaveProperty('PATH', '/usr/bin');
  });

  it('throws when claude produces no output', async () => {
    mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
    mockSpawn.mockReturnValue(mockChildProcess('', 0));

    await expect(
      CLAUDE_BACKEND.run(makeOpts()),
    ).rejects.toThrow(/without producing output/);
  });

  // -----------------------------------------------------------------------
  // Tests — runStream()
  // -----------------------------------------------------------------------

  describe('runStream()', () => {
    it('streams content from assistant messages', async () => {
      const lines = [
        JSON.stringify({ type: 'assistant', content: [{ type: 'text', text: 'Hello' }] }),
        JSON.stringify({ type: 'assistant', content: [{ type: 'text', text: 'Hello world' }] }),
        JSON.stringify({ type: 'result', result: 'Hello world' }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 0);
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      const chunks: string[] = [];
      for await (const chunk of CLAUDE_BACKEND.runStream!(makeOpts())) {
        chunks.push(chunk);
      }

      // De-duplication: "Hello" then " world" (delta)
      expect(chunks.join('')).toBe('Hello world');
    });

    it('uses stream-json output format and --include-partial-messages', async () => {
      const lines = [
        JSON.stringify({ type: 'result', result: 'hi' }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 0);
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      const chunks: string[] = [];
      for await (const chunk of CLAUDE_BACKEND.runStream!(makeOpts())) {
        chunks.push(chunk);
      }

      const spawnCall = mockSpawn.mock.calls[0];
      const args = spawnCall[1] as string[];
      expect(args).toContain('--output-format');
      expect(args[args.indexOf('--output-format') + 1]).toBe('stream-json');
      expect(args).toContain('--include-partial-messages');
    });

    it('applies peer messaging to streaming relays', async () => {
      const lines = [
        JSON.stringify({ type: 'result', result: 'hi' }),
        '',
      ].join('\n');

      mockClaudeVersion('2.1.226');
      mockSpawn.mockReturnValue(mockChildProcess(lines, 0));

      for await (const _ of CLAUDE_BACKEND.runStream!(makeOpts({
        peerMessaging: 'accept',
        sessionLabel: 'stream-review',
      }))) {
        // consume
      }

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args[args.indexOf('--settings') + 1]).toBe('{"crossSessionInbound":"accept"}');
      expect(args[args.indexOf('--name') + 1]).toBe('paf-stream-review');
    });

    it('throws ClaudeBackendError when claude not found (stream)', async () => {
      mockExecFileSync.mockImplementation((cmd: string) => {
        if (cmd === 'which') throw new Error('not found');
        return '';
      });

      const gen = CLAUDE_BACKEND.runStream!(makeOpts());
      await expect(gen.next()).rejects.toThrow(/claude CLI not found/);
    });

    it('handles stream errors', async () => {
      const lines = [
        JSON.stringify({ error: { message: 'overloaded' } }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 1);
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      const gen = CLAUDE_BACKEND.runStream!(makeOpts());
      await expect(gen.next()).rejects.toThrow(/stream error/i);
    });

    it('sets cwd to repoPath in spawn options', async () => {
      const lines = [
        JSON.stringify({ type: 'result', result: 'ok' }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 0);
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      for await (const _ of CLAUDE_BACKEND.runStream!(makeOpts())) {
        // consume
      }

      const spawnCall = mockSpawn.mock.calls[0];
      const opts = spawnCall[2] as Record<string, unknown>;
      expect(opts.cwd).toBe('/tmp/repo');
    });

    it('reports non-zero exit code with stderr content', async () => {
      const lines = [
        JSON.stringify({ type: 'result', result: 'partial' }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 1, { stderr: 'API error: rate limited' });
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      const gen = CLAUDE_BACKEND.runStream!(makeOpts());
      await expect(async () => {
        for await (const _ of gen) { /* consume */ }
      }).rejects.toThrow('API error: rate limited');
    });

    it('reports signal kill as error', async () => {
      const lines = [
        JSON.stringify({ type: 'result', result: 'ok' }),
        '',
      ].join('\n');

      const child = mockChildProcess(lines, 0, { signal: 'SIGKILL' });
      mockExecFileSync.mockReturnValue('/usr/local/bin/claude');
      mockSpawn.mockReturnValue(child);

      const gen = CLAUDE_BACKEND.runStream!(makeOpts());
      await expect(async () => {
        for await (const _ of gen) { /* consume */ }
      }).rejects.toThrow(/killed by signal SIGKILL/);
    });
  });

  describe('auth error detection', () => {
    it('does not recommend the removed `codex --full-auto` from a Codex host', () => {
      const text = defaultClaudeRemediation('codex');
      expect(text).toContain('codex --sandbox danger-full-access');
      expect(text).not.toContain('--full-auto');
    });

    it('isClaudeAuthError matches the canonical "Not logged in" message', () => {
      expect(isClaudeAuthError('Not logged in · Please run /login')).toBe(true);
      expect(isClaudeAuthError('Please run /login')).toBe(true);
      expect(isClaudeAuthError('You are not logged in.')).toBe(true);
    });

    it('isClaudeAuthError is case-insensitive', () => {
      expect(isClaudeAuthError('NOT LOGGED IN')).toBe(true);
    });

    it('isClaudeAuthError returns false for unrelated errors', () => {
      expect(isClaudeAuthError('Rate limit exceeded')).toBe(false);
      expect(isClaudeAuthError('Connection refused')).toBe(false);
      expect(isClaudeAuthError('')).toBe(false);
    });

    it('ClaudeAuthError carries a remediation field', () => {
      const err = new ClaudeAuthError();
      expect(err).toBeInstanceOf(ClaudeBackendError);
      expect(err.name).toBe('ClaudeAuthError');
      expect(err.remediation).toContain('/login');
    });
  });
});
