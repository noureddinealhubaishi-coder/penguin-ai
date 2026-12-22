import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

interface WorkflowStep {
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
  readonly if?: string;
}

interface WorkflowJob {
  readonly 'runs-on': string;
  readonly steps: readonly WorkflowStep[];
}

interface Workflow {
  readonly on: unknown;
  readonly jobs: Record<string, WorkflowJob>;
}

const raw = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const workflow = parse(raw) as Workflow;

// The repository uses the SHA-256 object format, so every job checks out with
// plain git instead of actions/checkout. That step has a `run`, but it is not a
// project command, so only `pnpm ...` steps are compared here.
const pnpmRuns = (job: WorkflowJob | undefined): string[] =>
  (job?.steps ?? [])
    .map((step) => step.run)
    .filter((run): run is string => typeof run === 'string' && run.startsWith('pnpm'));

describe('CI workflow', () => {
  it('parses as YAML with a trigger and four jobs', () => {
    expect(workflow.on).toBeDefined();
    expect(Object.keys(workflow.jobs)).toEqual([
      'check',
      'e2e',
      'path-guard-windows',
      'desktop-windows',
    ]);
    expect(workflow.jobs['check']?.['runs-on']).toBe('ubuntu-latest');
    expect(workflow.jobs['e2e']?.['runs-on']).toBe('ubuntu-latest');
    expect(workflow.jobs['path-guard-windows']?.['runs-on']).toBe('windows-2022');
    expect(workflow.jobs['desktop-windows']?.['runs-on']).toBe('windows-latest');
  });

  it('runs the path guard and workspace write tests on real Windows, including NTFS junctions', () => {
    expect(pnpmRuns(workflow.jobs['path-guard-windows'])).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm vitest run tests/unit/path-guard.test.ts --reporter=verbose',
      'pnpm vitest run tests/integration/file-write.windows.test.ts --reporter=verbose',
    ]);
  });

  it('runs the required checks in order on Ubuntu', () => {
    expect(pnpmRuns(workflow.jobs['check'])).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm check:tauri-config',
      'pnpm typecheck',
      'pnpm lint',
      'pnpm test',
      'pnpm build',
    ]);
  });

  it('builds the Windows installer and uploads MSI and NSIS files', () => {
    const steps = workflow.jobs['desktop-windows']?.steps ?? [];
    const build = steps.find((step) => step.name === 'Build desktop installer');
    expect(build?.run).toBe('pnpm desktop:build');

    const upload = steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload).toBeDefined();
    expect(upload?.with?.['if-no-files-found']).toBe('error');
    const path = String(upload?.with?.['path'] ?? '');
    expect(path).toContain('bundle/msi/*.msi');
    expect(path).toContain('bundle/nsis/*.exe');
  });

  it('runs Playwright against Chromium with system libraries on Ubuntu', () => {
    const job = workflow.jobs['e2e'];
    expect(job).toBeDefined();
    expect(pnpmRuns(job)).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm exec playwright install --with-deps chromium',
      'pnpm test:e2e',
    ]);

    const upload = job?.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.if).toBe('failure()');
    const path = String(upload?.with?.['path'] ?? '');
    expect(path).toContain('test-results/');
    expect(path).toContain('playwright-report/');
  });

  it('never pushes to main', () => {
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step.run ?? '').not.toMatch(/git\s+push/);
      expect(JSON.stringify(step.with ?? {})).not.toMatch(/(^|\W)main(\W|$)/);
    }
  });

  it('pins every action reference to a version or branch', () => {
    const uses = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .map((step) => step.uses)
      .filter((value): value is string => typeof value === 'string');

    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) {
      expect(action).toMatch(/@(v\d+|stable)$/);
    }
  });
});
