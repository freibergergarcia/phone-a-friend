/**
 * Every GitHub Action is pinned to a full commit SHA, so a moved or
 * compromised tag cannot change what runs in CI, release or npm publish.
 * Dependabot (github-actions ecosystem) bumps the SHA and the `# vX.Y.Z`
 * comment together.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '..', '.github', 'workflows');

describe('GitHub workflows', () => {
  const files = readdirSync(WORKFLOWS).filter(name => /\.ya?ml$/.test(name));

  it('has workflows to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s pins every action to a commit SHA', file => {
    const uses = [...readFileSync(join(WORKFLOWS, file), 'utf-8').matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(match => match[1]);
    // Local actions (./path) and docker:// images are not tag-resolved.
    const unpinned = uses.filter(ref => !ref.startsWith('./') && !ref.startsWith('docker://') && !/@[0-9a-f]{40}$/.test(ref));
    expect(unpinned).toEqual([]);
  });
});

describe('Dependabot release labels', () => {
  async function run(labels: string[], added: string, sender = 'dependabot[bot]') {
    const { load } = await import('js-yaml');
    const workflow = load(readFileSync(join(WORKFLOWS, 'auto-label.yml'), 'utf8')) as {
      jobs: Record<string, { steps: { with: { script: string } }[] }>;
    };
    const script = workflow.jobs['auto-label'].steps[0].with.script;
    const removed: string[] = [];
    const issues = { removeLabel: async ({ name }: { name: string }) => removed.push(name) };
    const repo = { id: 1, full_name: 'owner/repo' };
    const payload = { workflow_run: {
      path: '.github/workflows/label-check.yml', head_repository: repo,
      head_branch: 'deps', head_sha: 'abc', actor: { login: 'dependabot[bot]' },
    } };
    const pr = {
      number: 218, user: { login: 'dependabot[bot]' }, labels: labels.map(name => ({ name })),
      head: { repo, ref: 'deps', sha: 'abc' },
    };
    const pulls = { list: async () => ({ data: [pr] }) };
    const paginate = async () => labels.map(name => ({
      event: 'labeled', label: { name }, actor: { login: name === added ? sender : 'dependabot[bot]' },
    }));
    const execute = new Function('context', 'github', 'return (async () => {' + script + '})();');
    await execute({ payload, repo: {} }, { rest: { issues, pulls }, paginate });
    return removed;
  }

  it.each(['minor', 'major'])('removes an extra %s in either arrival order', async extra => {
    expect(await run(['dependencies', 'patch', extra], extra)).toEqual([extra]);
    expect(await run([extra, 'patch'], 'patch')).toEqual([extra]);
  });

  it('leaves single labels and manual overrides alone', async () => {
    expect(await run(['minor'], 'minor')).toEqual([]);
    expect(await run(['patch'], 'patch')).toEqual([]);
    expect(await run(['patch', 'major'], 'major', 'maintainer')).toEqual([]);
  });
});
