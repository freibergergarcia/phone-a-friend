import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DetectionReport } from '../src/detection.js';
import type { ExecutableInfo, PafIdentity } from '../src/diagnostics.js';

// Mock detection and config modules
const { mockDetectAll, mockLoadConfig, mockConfigPaths } = vi.hoisted(() => ({
  mockDetectAll: vi.fn(),
  mockLoadConfig: vi.fn(),
  mockConfigPaths: vi.fn(),
}));

const { mockInspectExecutables, mockAttachModelAndCapabilities, mockInspectPafIdentity } = vi.hoisted(() => ({
  mockInspectExecutables: vi.fn(),
  mockAttachModelAndCapabilities: vi.fn(),
  mockInspectPafIdentity: vi.fn(),
}));

const { mockClaudeMarketplaceStatus } = vi.hoisted(() => ({
  // Default: not registered, so no marketplace advisory.
  mockClaudeMarketplaceStatus: vi.fn(() => ({
    registered: null,
    expected: { kind: 'github', repo: 'freibergergarcia/phone-a-friend' },
    matches: false,
    missingPath: false,
    pafOwned: false,
  })),
}));

const { mockCodexMarketplaceStatus } = vi.hoisted(() => ({
  // Default: not registered, so no Codex marketplace advisory, and the real
  // $CODEX_HOME/config.toml is never read.
  mockCodexMarketplaceStatus: vi.fn(() => ({
    registered: null,
    expected: 'freibergergarcia/phone-a-friend',
    matches: false,
    missingPath: false,
    pafOwned: false,
  })),
}));

const { mockIsPluginInstalled, mockIsOpenCodeInstalled, mockIsCodexInstalled, mockIsPiInstalled, mockIsGrokInstalled } = vi.hoisted(() => ({
  mockIsPluginInstalled: vi.fn(),
  mockIsOpenCodeInstalled: vi.fn(),
  mockIsCodexInstalled: vi.fn(),
  mockIsPiInstalled: vi.fn(),
  mockIsGrokInstalled: vi.fn(),
}));

vi.mock('../src/detection.js', () => ({
  detectAll: mockDetectAll,
  decorateOpenCodeModels: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  loadConfig: mockLoadConfig,
  configPaths: mockConfigPaths,
  DEFAULT_CONFIG: {
    defaults: { backend: 'codex', sandbox: 'read-only', timeout: 600, include_diff: false },
  },
}));

// Executable diagnostics spawn real `--version` probes; keep doctor tests
// hermetic by mocking the module and injecting fixtures per test.
vi.mock('../src/diagnostics.js', () => ({
  inspectExecutables: mockInspectExecutables,
  attachModelAndCapabilities: mockAttachModelAndCapabilities,
  inspectPafIdentity: mockInspectPafIdentity,
}));

vi.mock('../src/installer.js', async () => {
  const actual = await vi.importActual<typeof import('../src/installer.js')>('../src/installer.js');
  return {
    isPluginInstalled: mockIsPluginInstalled,
    isOpenCodeInstalled: mockIsOpenCodeInstalled,
    isCodexInstalled: mockIsCodexInstalled,
    isPiInstalled: mockIsPiInstalled,
    isGrokInstalled: mockIsGrokInstalled,
    claudeMarketplaceStatus: mockClaudeMarketplaceStatus,
    describeClaudeMarketplaceSource: actual.describeClaudeMarketplaceSource,
    codexMarketplaceStatus: mockCodexMarketplaceStatus,
    describeCodexMarketplace: actual.describeCodexMarketplace,
    codexMarketplaceFix: actual.codexMarketplaceFix,
    MARKETPLACE_NAME: actual.MARKETPLACE_NAME,
    GITHUB_REPO: actual.GITHUB_REPO,
  };
});

// Helper: build a detection report
function makeReport(overrides?: Partial<DetectionReport>): DetectionReport {
  return {
    api: [],
    cli: [
      { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found in PATH', installHint: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', optional: true },
      { name: 'codex', category: 'cli', available: true, detail: 'OpenAI Codex CLI (found in PATH)', installHint: 'npm install -g @openai/codex' },
      { name: 'gemini', category: 'cli', available: false, detail: 'not found in PATH', installHint: 'npm install -g @google/gemini-cli' },
    ],
    local: [
      { name: 'ollama', category: 'local', available: true, detail: 'http://localhost:11434 (2 models)', installHint: '', models: ['qwen3:latest', 'llama3.2:latest'] },
    ],
    host: [
      { name: 'claude', category: 'host', available: true, detail: 'Claude Code CLI (found in PATH)', installHint: 'npm install -g @anthropic-ai/claude-code' },
    ],
    environment: {
      tmux: { active: false, installed: true },
      agentTeams: { enabled: false },
    },
    ...overrides,
  };
}

type Candidate = ExecutableInfo['candidates'][number];

function candidate(path: string, version: string | null, versionStatus: Candidate['versionStatus'] = 'ok', versionError?: string): Candidate {
  return { path, resolvedPath: path, version, versionStatus, ...(versionError ? { versionError } : {}) };
}

function executableInfo(command: string, candidates: Candidate[], guidance: string[] = []): ExecutableInfo {
  const versions = new Set(candidates.map(c => c.version).filter(Boolean));
  return {
    command,
    selected: candidates[0] ?? null,
    candidates,
    shadowed: candidates.length > 1,
    versionMismatch: versions.size > 1,
    guidance,
  };
}

function pafIdentity(overrides?: Partial<PafIdentity>): PafIdentity {
  return {
    version: '4.4.0',
    packageRoot: '/checkout/phone-a-friend',
    entry: '/checkout/phone-a-friend/dist/index.js',
    pathCandidates: [],
    runningDiffersFromPath: false,
    guidance: [],
    ...overrides,
  };
}

describe('doctor', () => {
  let doctor: typeof import('../src/doctor.js');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockConfigPaths.mockReturnValue({
      user: '/home/test/.config/phone-a-friend/config.toml',
      repo: null,
    });
    mockLoadConfig.mockReturnValue({
      defaults: { backend: 'codex', sandbox: 'read-only', timeout: 600, include_diff: false },
    });
    mockIsPluginInstalled.mockReturnValue(true);
    mockIsOpenCodeInstalled.mockReturnValue(false);
    mockIsCodexInstalled.mockReturnValue(false);
    mockIsPiInstalled.mockReturnValue(false);
    mockIsGrokInstalled.mockReturnValue(false);
    mockInspectExecutables.mockResolvedValue(undefined);
    mockAttachModelAndCapabilities.mockReturnValue(undefined);
    mockInspectPafIdentity.mockReturnValue(pafIdentity());
    doctor = await import('../src/doctor.js');
  });

  it.each([false, true])('includes optional API readiness in human and JSON reports (%s)', async available => {
    mockDetectAll.mockResolvedValue(makeReport({ cli: [], local: [], host: [], api: [{
      name: 'xai', category: 'api', available, optional: true,
      detail: available ? 'XAI_API_KEY set (not validated)' : 'XAI_API_KEY not set',
      installHint: 'Set XAI_API_KEY (https://console.x.ai)',
    }] }));
    const human = await doctor.doctor();
    expect(human.output).toContain('API:');
    expect(human.output).toContain('xai');
    const result = await doctor.doctor({ json: true });
    const json = JSON.parse(result.output);
    expect(json.backends.api[0].available).toBe(available);
    expect(json.summary).toEqual({ available: available ? 1 : 0, total: available ? 1 : 0 });
    expect(result.exitCode).toBe(available ? 0 : 2);
  });

  describe('human-readable output', () => {
    it('returns health check output with system info', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('Health Check');
      expect(result.output).toContain('Node.js');
    });

    it('shows CLI backends with availability marks', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      // Available backend gets checkmark
      expect(result.output).toMatch(/codex/);
      // Unavailable backend gets X
      expect(result.output).toMatch(/gemini/);
    });

    it('shows local backends (Ollama)', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('ollama');
      expect(result.output).toContain('2 models');
    });

    it('shows host integrations separately', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('Host');
      expect(result.output).toContain('claude');
    });

    it('shows host install status separately', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('Host Install Status');
      expect(result.output).toContain('Claude plugin');
      expect(result.output).toContain('OpenCode commands/skills');
    });

    it('reports the pi skills install status in text and JSON', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      expect((await doctor.doctor()).output).toMatch(/! pi skills .*not installed/);

      mockIsPiInstalled.mockReturnValue(true);
      expect((await doctor.doctor()).output).toMatch(/pi skills .*installed/);
      expect((await doctor.doctor()).output).not.toMatch(/pi skills .*not installed/);
      expect(JSON.parse((await doctor.doctor({ json: true })).output).hostInstallations.pi).toBe(true);
    });

    it('reports the Grok skills install status in text and JSON', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      expect((await doctor.doctor()).output).toMatch(/! Grok skills .*not installed/);

      mockIsGrokInstalled.mockReturnValue(true);
      expect((await doctor.doctor()).output).toMatch(/Grok skills .*installed/);
      expect((await doctor.doctor()).output).not.toMatch(/Grok skills .*not installed/);
      expect(JSON.parse((await doctor.doctor({ json: true })).output).hostInstallations.grok).toBe(true);
    });

    it('shows install hints for missing backends', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('npm install -g @google/gemini-cli');
    });

    it('shows default backend from config', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      expect(result.output).toContain('Default');
      expect(result.output).toContain('codex');
    });

    it('shows relay backend summary count', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();

      // codex + ollama = 2 available out of 3 countable relay backends.
      // Missing optional Antigravity is shown but excluded from the denominator.
      expect(result.output).toContain('2');
    });
  });

  describe('exit codes', () => {
    it('returns 0 when all relay backends are healthy', async () => {
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found', installHint: 'install antigravity', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(0);
    });

    it('returns 1 when some implemented backends have issues', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();
      // gemini unavailable -> exit 1
      expect(result.exitCode).toBe(1);
    });

    it('returns 2 when no relay backends are available', async () => {
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: false, detail: 'not found', installHint: 'install codex' },
          { name: 'gemini', category: 'cli', available: false, detail: 'not found', installHint: 'install gemini' },
          { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found', installHint: 'install antigravity', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: false, detail: 'not installed', installHint: 'install ollama' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(2);
    });

    it('does not penalize Claude-only installs missing the optional OpenCode CLI', async () => {
      // A Claude-only user with codex+gemini+ollama healthy but no OpenCode
      // CLI should still see exit code 0. The opencode entry is `optional`
      // when absent, so it must not count toward the denominator.
      // (Without this, adding OpenCode to CLI_BACKENDS would silently
      // poison every existing Claude user's `phone-a-friend doctor` check.)
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found', installHint: 'install antigravity', optional: true },
          { name: 'opencode', category: 'cli', available: false, detail: 'not found', installHint: 'install opencode', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('3 of 3 relay backends ready');
    });

    it('does not fail when the optional Grok CLI is missing', async () => {
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'grok', category: 'cli', available: false, detail: 'grok not found in PATH', installHint: 'npm install -g @xai-official/grok', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('grok not found in PATH');
      expect(result.output).toContain('3 of 3 relay backends ready');
    });

    it('counts optional Antigravity toward the denominator when present', async () => {
      const report = makeReport({
        cli: [
          { name: 'antigravity', category: 'cli', available: true, detail: 'agy found', installHint: '', optional: true },
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'opencode', category: 'cli', available: false, detail: 'not found', installHint: '', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('4 of 4 relay backends ready');
    });

    it('counts optional OpenCode toward the denominator when present', async () => {
      // If the user installs OpenCode, it joins the count. Optional-and-
      // available means "the user opted in; treat it like any other backend."
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found', installHint: '', optional: true },
          { name: 'opencode', category: 'cli', available: true, detail: 'found', installHint: '', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('4 of 4 relay backends ready');
    });

    it('JSON summary stays in lockstep with exit code', async () => {
      // Codex's specific concern: the human-readable summary used to count
      // all backends while exit code filtered planned. JSON had the same
      // bug. This test pins that all three (human, JSON, exit code) apply
      // the same `countableBackends` filter.
      const report = makeReport({
        cli: [
          { name: 'codex', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'gemini', category: 'cli', available: true, detail: 'found', installHint: '' },
          { name: 'antigravity', category: 'cli', available: false, detail: 'agy not found', installHint: '', optional: true },
          { name: 'opencode', category: 'cli', available: false, detail: 'not found', installHint: '', optional: true },
        ],
        local: [
          { name: 'ollama', category: 'local', available: true, detail: 'running', installHint: '' },
        ],
      });
      mockDetectAll.mockResolvedValue(report);
      const json = JSON.parse((await doctor.doctor({ json: true })).output);
      expect(json.summary).toEqual({ available: 3, total: 3 });
      expect(json.exitCode).toBe(0);
    });
  });

  describe('JSON output', () => {
    it('returns structured JSON when json flag is set', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor({ json: true });

      const parsed = JSON.parse(result.output);
      expect(parsed.system).toBeDefined();
      expect(parsed.backends).toBeDefined();
      expect(parsed.backends.cli).toBeDefined();
      expect(parsed.backends.local).toBeDefined();
      expect(parsed.host).toBeDefined();
      expect(parsed.hostInstallations).toEqual({ claude: true, opencode: false, codex: false, pi: false, grok: false });
      expect(parsed.default).toBe('codex');
      expect(parsed.exitCode).toBeDefined();
    });

    it('JSON includes relay backend count', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor({ json: true });
      const parsed = JSON.parse(result.output);

      expect(parsed.summary.available).toBe(2);
      expect(parsed.summary.total).toBe(3);
    });
  });

  describe('executable diagnostics', () => {
    const NVM_CODEX = '/home/test/.nvm/versions/node/v24/bin/codex';
    const BREW_CODEX = '/usr/local/bin/codex';

    function reportWithCodexMismatch(): DetectionReport {
      const report = makeReport();
      const info = executableInfo('codex', [
        candidate(NVM_CODEX, '0.153.4'),
        candidate(BREW_CODEX, '0.146.0'),
      ], [
        `PaF subprocesses run the first PATH match for "codex": ${NVM_CODEX} (0.153.4). Also on PATH: ${BREW_CODEX} (0.146.0).`,
        'These installs report different versions. If a relay fails on a model or flag that a newer codex supports, put that install\'s directory earlier in PATH for the PaF process, or remove the duplicates.',
      ]);
      report.cli.find(b => b.name === 'codex')!.executable = info;
      report.host.push({ name: 'codex', category: 'host', available: true, detail: 'found', installHint: '', executable: info });
      return report;
    }

    it('shows the executable PaF will spawn and the other PATH candidates', async () => {
      mockDetectAll.mockResolvedValue(reportWithCodexMismatch());
      const result = await doctor.doctor();

      expect(mockInspectExecutables).toHaveBeenCalledOnce();
      expect(result.output).toContain(`exec: ${NVM_CODEX} (0.153.4)`);
      expect(result.output).toContain(`also on PATH: ${BREW_CODEX} (0.146.0)`);
      expect(result.output).toContain('[versions differ]');
    });

    it('advises when the installed OpenCode is the 2.x line', async () => {
      // @opencode/cli 2.x rejects --dir and --pure; PaF adapts its arguments
      // but --fast / backends.opencode.pure have no effect, and the published
      // docs still describe 1.x. Doctor says so once, from the version probe.
      const report = makeReport();
      report.cli.push({ name: 'opencode', category: 'cli', available: true, detail: 'found', installHint: '', executable: executableInfo('opencode', [candidate('/usr/local/bin/opencode', '2.0.14')]) });
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();
      expect(result.output).toMatch(/OpenCode 2\.x \(2\.0\.14\)/);
      expect(result.output).toMatch(/--fast.*no effect/);
      const parsed = JSON.parse((await doctor.doctor({ json: true })).output);
      expect(parsed.advisories).toEqual(expect.arrayContaining([expect.stringMatching(/OpenCode 2\.x/)]));
    });

    it('stays silent about the OpenCode line on 1.x', async () => {
      const report = makeReport();
      report.cli.push({ name: 'opencode', category: 'cli', available: true, detail: 'found', installHint: '', executable: executableInfo('opencode', [candidate('/usr/local/bin/opencode', '1.18.32')]) });
      mockDetectAll.mockResolvedValue(report);
      expect((await doctor.doctor()).output).not.toMatch(/OpenCode 2\.x/);
    });

    describe('pi', () => {
      const PI = '/usr/local/bin/pi';
      const piEntry = (version: string | null, status: Candidate['versionStatus'] = 'ok') => ({
        name: 'pi', category: 'cli' as const, available: true, detail: 'Pi coding agent (pi found in PATH)', installHint: '',
        optional: true, executable: executableInfo('pi', [candidate(PI, version, status)]),
      });

      it('advises when the installed pi is older than the minimum, without OpenCode installed', async () => {
        const report = makeReport();
        report.cli.push(piEntry('0.78.4'));
        mockDetectAll.mockResolvedValue(report);
        const result = await doctor.doctor();
        expect(result.output).toMatch(/pi 0\.78\.4 .*older than 0\.79\.0/);
        expect(result.output).toContain('npm install -g @earendil-works/pi-coding-agent');
        // The OpenCode-only Ollama advisory stays tied to OpenCode.
        expect(result.output).not.toMatch(/OpenCode detected/);
        const parsed = JSON.parse((await doctor.doctor({ json: true })).output);
        expect(parsed.advisories).toEqual([expect.stringMatching(/pi 0\.78\.4/)]);
      });

      it('stays silent on a supported pi, and does not change the exit code either way', async () => {
        const supported = makeReport();
        supported.cli.push(piEntry('0.87.1'));
        mockDetectAll.mockResolvedValue(supported);
        const ok = await doctor.doctor();
        expect(ok.output).toContain(`exec: ${PI} (0.87.1)`);
        expect(ok.output).not.toMatch(/older than/);

        const old = makeReport();
        old.cli.push(piEntry('0.78.4'));
        mockDetectAll.mockResolvedValue(old);
        expect((await doctor.doctor()).exitCode).toBe(ok.exitCode);
      });

      it('advises that --fast has no effect when Grok is installed, without changing the exit code', async () => {
        const report = makeReport();
        report.cli.push({
          name: 'grok', category: 'cli', available: true, detail: 'Grok Build (grok found in PATH)', installHint: '',
          optional: true,
        });
        mockDetectAll.mockResolvedValue(report);
        const result = await doctor.doctor();
        expect(result.output).toContain('--fast has no effect for --to grok');
        expect(result.output).toContain('only in folders Grok trusts; `grok inspect` shows whether this one is');
        expect(result.output).toContain('PaF turns Grok\'s cross-session memory off for relays (GROK_MEMORY=0)');
        expect(result.exitCode).toBe((await doctor.doctor()).exitCode);

        const absent = makeReport();
        mockDetectAll.mockResolvedValue(absent);
        expect((await doctor.doctor()).output).not.toContain('--fast has no effect for --to grok');
      });

      it('leaves an unreadable pi version to the generic probe advisory', async () => {
        const report = makeReport();
        report.cli.push(piEntry(null, 'timeout'));
        mockDetectAll.mockResolvedValue(report);
        expect((await doctor.doctor()).output).not.toMatch(/older than/);
      });

      it('keeps the OpenCode advisories when both are installed', async () => {
        const report = makeReport();
        report.cli.push({ name: 'opencode', category: 'cli', available: true, detail: 'found', installHint: '', executable: executableInfo('opencode', [candidate('/usr/local/bin/opencode', '2.0.14')]) });
        report.cli.push(piEntry('0.78.4'));
        mockDetectAll.mockResolvedValue(report);
        const parsed = JSON.parse((await doctor.doctor({ json: true })).output);
        expect(parsed.advisories).toEqual(expect.arrayContaining([
          expect.stringMatching(/OpenCode 2\.x/),
          expect.stringMatching(/pi 0\.78\.4/),
        ]));
      });

      it('shows the configured provider and model, and says when pi picks its own', async () => {
        const configured = makeReport();
        configured.cli.push({
          ...piEntry('0.87.1'),
          model: {
            requested: 'mlx-community/Qwen3.5-9B-MLX-4bit', requestedSource: 'paf-config', reported: null, reportedNote: 'Unknown',
            provider: { requested: 'mlx', requestedSource: 'paf-config' },
          },
        });
        mockDetectAll.mockResolvedValue(configured);
        const output = (await doctor.doctor()).output;
        expect(output).toContain('provider: mlx (from PaF config)');
        expect(output).toContain('model: requested=mlx-community/Qwen3.5-9B-MLX-4bit (from PaF config), reported=unknown');

        const unset = makeReport();
        unset.cli.push({
          ...piEntry('0.87.1'),
          model: { requested: null, requestedSource: 'backend-default', reported: null, reportedNote: 'Unknown', provider: { requested: null, requestedSource: 'backend-default' } },
        });
        mockDetectAll.mockResolvedValue(unset);
        expect((await doctor.doctor()).output).toContain("provider: pi's default");

        const invalid = makeReport();
        invalid.cli.push({
          ...piEntry('0.87.1'),
          model: { requested: null, requestedSource: 'backend-default', reported: null, reportedNote: 'Unknown', provider: { requested: null, requestedSource: 'invalid' } },
        });
        mockDetectAll.mockResolvedValue(invalid);
        expect((await doctor.doctor()).output).toMatch(/provider: invalid \[backends\.pi\] provider in PaF config/);
      });

      it('prints no provider line for other backends', async () => {
        const report = makeReport();
        const codex = report.cli.find(b => b.name === 'codex')!;
        codex.executable = executableInfo('codex', [candidate('/usr/local/bin/codex', '0.153.4')]);
        codex.model = { requested: 'gpt-6-astra', requestedSource: 'paf-config', reported: null, reportedNote: 'Unknown' };
        mockDetectAll.mockResolvedValue(report);
        expect((await doctor.doctor()).output).not.toContain('provider:');
      });
    });

    it('surfaces version-mismatch guidance as an advisory', async () => {
      mockDetectAll.mockResolvedValue(reportWithCodexMismatch());
      const result = await doctor.doctor();

      expect(result.output).toContain('Advisories');
      expect(result.output).toContain('first PATH match for "codex"');
      expect(result.output).toContain('earlier in PATH');
    });

    it('does not repeat the executable block for a host entry already detailed as a relay backend', async () => {
      mockDetectAll.mockResolvedValue(reportWithCodexMismatch());
      const result = await doctor.doctor();

      const execLines = result.output.split('\n').filter(l => l.includes(`exec: ${NVM_CODEX}`));
      expect(execLines).toHaveLength(1);
      expect(result.output).toContain('exec: same as relay backend "codex" above');
    });

    it('stays quiet for duplicates that report the same version', async () => {
      const report = makeReport();
      report.cli.find(b => b.name === 'codex')!.executable = executableInfo('codex', [
        candidate(NVM_CODEX, '0.153.4'),
        candidate(BREW_CODEX, '0.153.4'),
      ], ['All probed candidates report the same version; no action needed unless one is stale.']);
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();

      expect(result.output).toContain('also on PATH');
      expect(result.output).not.toContain('[versions differ]');
      expect(result.output).not.toContain('no action needed');
    });

    it('reports a failed or timed-out version probe honestly and as an advisory', async () => {
      const report = makeReport();
      report.cli.find(b => b.name === 'codex')!.executable = executableInfo('codex', [
        candidate(NVM_CODEX, null, 'timeout', '--version did not finish within 5s'),
      ], [`Could not determine the version of ${NVM_CODEX}: --version did not finish within 5s. Run "${NVM_CODEX} --version" manually to inspect it.`]);
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();

      expect(result.output).toContain(`exec: ${NVM_CODEX} (version timeout)`);
      expect(result.output).toContain('Could not determine the version');
      // Diagnostics never change the exit code: gemini is still the only gap.
      expect(result.exitCode).toBe(1);
    });

    it('renders Claude host diagnostics even though Claude is categorized as a host', async () => {
      const report = makeReport();
      report.host.find(b => b.name === 'claude')!.executable = executableInfo('claude', [
        candidate('/home/test/.local/bin/claude', '2.1.263'),
      ]);
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();

      expect(result.output).toContain('exec: /home/test/.local/bin/claude (2.1.263)');
    });

    it('includes the configured Claude model in human output', async () => {
      const report = makeReport();
      const claude = report.host.find(b => b.name === 'claude')!;
      claude.executable = executableInfo('claude', [candidate('/test/claude', '2.1.263')]);
      claude.model = { requested: 'configured-claude', requestedSource: 'paf-config', reported: null, reportedNote: 'Unknown' };
      mockDetectAll.mockResolvedValue(report);
      expect((await doctor.doctor()).output).toContain('requested=configured-claude (from PaF config), reported=unknown');
    });

    it.each([0, 1])('keeps private version-probe text out of human and JSON output (exit %s)', async (exit) => {
      const dir = mkdtempSync(join(tmpdir(), 'paf-doctor-private-'));
      try {
        writeFileSync(join(dir, 'codex'), `#!/bin/sh\necho 'SYNTHETIC_PRIVATE_TOKEN=marker' >&2\nexit ${exit}\n`, { mode: 0o755 });
        const real = await vi.importActual<typeof import('../src/diagnostics.js')>('../src/diagnostics.js');
        const report = makeReport();
        report.cli.find(b => b.name === 'codex')!.executable = await real.inspectExecutable('codex', { env: { PATH: dir } });
        mockDetectAll.mockResolvedValue(report);
        for (const json of [false, true]) {
          const result = await doctor.doctor({ json });
          expect(result.output).not.toContain('SYNTHETIC_PRIVATE_TOKEN');
          expect(result.output).toContain(exit ? 'exit code 1' : 'unrecognized version output');
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it('distinguishes the requested model from the backend-reported model', async () => {
      const report = makeReport();
      const codex = report.cli.find(b => b.name === 'codex')!;
      codex.executable = executableInfo('codex', [candidate(NVM_CODEX, '0.153.4')]);
      codex.model = {
        requested: 'gpt-6-astra',
        requestedSource: 'paf-config',
        reported: null,
        reportedNote: 'Unknown: doctor does not run backends.',
      };
      const ollama = report.local[0];
      ollama.executable = executableInfo('ollama', [candidate('/usr/local/bin/ollama', '0.30.8')]);
      ollama.model = { requested: null, requestedSource: 'backend-default', reported: null, reportedNote: 'Unknown' };
      mockDetectAll.mockResolvedValue(report);
      const result = await doctor.doctor();

      expect(result.output).toContain('model: requested=gpt-6-astra (from PaF config), reported=unknown');
      expect(result.output).toContain('model: requested=backend default, reported=unknown');
      expect(result.output).toContain('local client (relay uses HTTP):');
    });

    it('shows the running PaF build and flags a different PATH install', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      mockInspectPafIdentity.mockReturnValue(pafIdentity({
        pathCandidates: [
          candidate('/home/test/.nvm/versions/node/v24/bin/phone-a-friend', '4.0.0'),
          candidate('/usr/local/bin/phone-a-friend', '2.7.1'),
        ],
        runningDiffersFromPath: true,
        guidance: ['This doctor run is PaF 4.4.0 at /checkout/phone-a-friend, but "phone-a-friend" on PATH resolves to /home/test/.nvm/versions/node/v24/bin/phone-a-friend (4.0.0).'],
      }));
      const result = await doctor.doctor();

      expect(result.output).toContain('phone-a-friend 4.4.0 (running from /checkout/phone-a-friend)');
      expect(result.output).toContain('on PATH: /home/test/.nvm/versions/node/v24/bin/phone-a-friend (4.0.0) [differs from this run]');
      expect(result.output).toContain('also on PATH: /usr/local/bin/phone-a-friend (2.7.1)');
      expect(result.output).toContain('on PATH resolves to');
    });

    it('says so when phone-a-friend is not on PATH', async () => {
      mockDetectAll.mockResolvedValue(makeReport());
      const result = await doctor.doctor();
      expect(result.output).toContain('on PATH: phone-a-friend not found');
    });

    it('JSON output carries the same facts as additive fields', async () => {
      const report = reportWithCodexMismatch();
      const codex = report.cli.find(b => b.name === 'codex')!;
      codex.model = { requested: null, requestedSource: 'backend-default', reported: null, reportedNote: 'Unknown' };
      codex.capabilities = {
        declared: { resumeStrategy: 'native-session', requiresClientSessionId: false, localFileAccess: true },
        verification: 'declared-only',
        verificationNote: 'Declared by the PaF adapter in source; not verified against the installed CLI.',
      };
      mockDetectAll.mockResolvedValue(report);
      mockInspectPafIdentity.mockReturnValue(pafIdentity({
        pathCandidates: [candidate('/usr/local/bin/phone-a-friend', '4.0.0')],
        runningDiffersFromPath: true,
        guidance: ['differs'],
      }));
      const parsed = JSON.parse((await doctor.doctor({ json: true })).output);

      expect((await doctor.doctor()).output).toContain('adapter capabilities (not CLI-verified): resume=native-session');

      // Existing contract untouched.
      expect(parsed.system.version).toBeDefined();
      expect(parsed.summary).toEqual({ available: 2, total: 3 });
      expect(parsed.exitCode).toBe(1);

      // New, additive.
      expect(parsed.system.paf.version).toBe('4.4.0');
      expect(parsed.system.paf.runningDiffersFromPath).toBe(true);
      expect(parsed.system.paf.pathCandidates[0].version).toBe('4.0.0');

      const jsonCodex = parsed.backends.cli.find((b: { name: string }) => b.name === 'codex');
      expect(jsonCodex.executable.selected.path).toBe(NVM_CODEX);
      expect(jsonCodex.executable.selected.version).toBe('0.153.4');
      expect(jsonCodex.executable.candidates).toHaveLength(2);
      expect(jsonCodex.executable.versionMismatch).toBe(true);
      expect(jsonCodex.model.requested).toBeNull();
      expect(jsonCodex.model.reported).toBeNull();
      expect(jsonCodex.capabilities.verification).toBe('declared-only');
      expect(parsed.advisories).toEqual(expect.arrayContaining([expect.stringContaining('first PATH match'), 'differs']));
    });

    it('never dumps the environment or config into JSON output', async () => {
      mockDetectAll.mockResolvedValue(reportWithCodexMismatch());
      const raw = (await doctor.doctor({ json: true })).output;
      const parsed = JSON.parse(raw);
      expect(parsed).not.toHaveProperty('env');
      expect(parsed).not.toHaveProperty('PATH');
      expect(parsed).not.toHaveProperty('config');
      expect(raw).not.toContain('"PATH"');
    });
  });
});

describe('Codex marketplace advisory', () => {
  const checkout = '/Users/me/src/phone-a-friend';

  it('says nothing when the marketplace is unregistered or matches', async () => {
    const { codexMarketplaceAdvisory } = await import('../src/doctor.js');
    expect(codexMarketplaceAdvisory({ registered: null, expected: checkout, matches: false, missingPath: false, pafOwned: false })).toBeNull();
    expect(codexMarketplaceAdvisory({
      registered: { kind: 'local', path: checkout }, expected: checkout, matches: true, missingPath: false, pafOwned: false,
    })).toBeNull();
  });

  it('names a GitHub registration and asks for --force-marketplace-sync from a checkout', async () => {
    const { codexMarketplaceAdvisory } = await import('../src/doctor.js');
    const text = codexMarketplaceAdvisory({
      registered: { kind: 'git', source: 'https://github.com/freibergergarcia/phone-a-friend.git' },
      expected: checkout,
      matches: false,
      missingPath: false,
      pafOwned: false,
    });
    expect(text).toContain("Codex's phone-a-friend-marketplace is registered from GitHub freibergergarcia/phone-a-friend");
    expect(text).toContain(`this install uses folder ${checkout}`);
    expect(text).toContain('`phone-a-friend plugin update --codex --force-marketplace-sync`');
  });

  it('names a missing folder and the plain update when PaF owns it', async () => {
    const { codexMarketplaceAdvisory } = await import('../src/doctor.js');
    const text = codexMarketplaceAdvisory({
      registered: { kind: 'local', path: '/old/node_modules/@freibergergarcia/phone-a-friend' },
      expected: 'freibergergarcia/phone-a-friend',
      matches: false,
      missingPath: true,
      pafOwned: true,
    });
    expect(text).toContain('(that folder no longer exists)');
    expect(text).toContain('this install uses GitHub freibergergarcia/phone-a-friend');
    expect(text).toContain('`phone-a-friend plugin update --codex`');
    expect(text).not.toContain('--force-marketplace-sync');
  });

  it('names the Codex remove command for a registration PaF cannot restore', async () => {
    const { codexMarketplaceAdvisory } = await import('../src/doctor.js');
    const text = codexMarketplaceAdvisory({
      registered: { kind: 'other', type: 'npm' },
      expected: 'freibergergarcia/phone-a-friend',
      matches: false,
      missingPath: false,
      pafOwned: false,
    });
    expect(text).toContain('registered from a npm source');
    expect(text).toContain('`codex plugin marketplace remove phone-a-friend-marketplace`, then `phone-a-friend plugin update --codex`');
    expect(text).not.toContain('--force-marketplace-sync');
  });

  it('appears in doctor --json advisories', async () => {
    mockCodexMarketplaceStatus.mockReturnValueOnce({
      registered: { kind: 'git', source: 'https://github.com/freibergergarcia/phone-a-friend.git' },
      expected: checkout,
      matches: false,
      missingPath: false,
      pafOwned: false,
    } as never);
    mockDetectAll.mockResolvedValue(makeReport());
    mockLoadConfig.mockReturnValue({ defaults: { backend: 'codex', sandbox: 'read-only', timeout: 600, include_diff: false } });
    mockConfigPaths.mockReturnValue({ user: '/home/test/.config/phone-a-friend/config.toml', repo: null });
    const { doctor } = await import('../src/doctor.js');
    const result = await doctor({ json: true });
    expect(JSON.parse(result.output).advisories).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Codex's phone-a-friend-marketplace is registered from GitHub/)]),
    );
  });
});

describe('Claude marketplace advisory', () => {
  const expected = { kind: 'github' as const, repo: 'freibergergarcia/phone-a-friend' };

  it('says nothing when the marketplace is unregistered or matches', async () => {
    const { claudeMarketplaceAdvisory } = await import('../src/doctor.js');
    expect(claudeMarketplaceAdvisory({ registered: null, expected, matches: false, missingPath: false, pafOwned: false })).toBeNull();
    expect(claudeMarketplaceAdvisory({ registered: expected, expected, matches: true, missingPath: false, pafOwned: false })).toBeNull();
  });

  it('names the stale folder and the plain update when PaF owns it', async () => {
    const { claudeMarketplaceAdvisory } = await import('../src/doctor.js');
    const text = claudeMarketplaceAdvisory({
      registered: { kind: 'directory', path: '/old/node_modules/@freibergergarcia/phone-a-friend' },
      expected,
      matches: false,
      missingPath: false,
      pafOwned: true,
    });
    expect(text).toContain('folder /old/node_modules/@freibergergarcia/phone-a-friend');
    expect(text).toContain('GitHub freibergergarcia/phone-a-friend');
    expect(text).toContain('`phone-a-friend plugin update --claude`');
    expect(text).not.toContain('--force-marketplace-sync');
  });

  it('asks for --force-marketplace-sync for a missing folder PaF cannot prove it made', async () => {
    const { claudeMarketplaceAdvisory } = await import('../src/doctor.js');
    const text = claudeMarketplaceAdvisory({
      registered: { kind: 'directory', path: '/gone' },
      expected,
      matches: false,
      missingPath: true,
      pafOwned: false,
    });
    expect(text).toContain('(that folder no longer exists)');
    expect(text).toContain('--force-marketplace-sync');
  });

  it('appears in doctor --json advisories', async () => {
    mockClaudeMarketplaceStatus.mockReturnValueOnce({
      registered: { kind: 'directory', path: '/gone' },
      expected,
      matches: false,
      missingPath: true,
      pafOwned: false,
    });
    mockDetectAll.mockResolvedValue(makeReport());
    mockLoadConfig.mockReturnValue({ defaults: { backend: 'codex', sandbox: 'read-only', timeout: 600, include_diff: false } });
    mockConfigPaths.mockReturnValue({ user: '/home/test/.config/phone-a-friend/config.toml', repo: null });
    const { doctor } = await import('../src/doctor.js');
    const result = await doctor({ json: true });
    expect(JSON.parse(result.output).advisories).toEqual(
      expect.arrayContaining([expect.stringMatching(/phone-a-friend-marketplace is registered from folder \/gone/)]),
    );
  });
});
