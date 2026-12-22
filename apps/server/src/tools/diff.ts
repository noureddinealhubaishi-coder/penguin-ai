import type { ChangePlanAction } from '@penguin/core';

/** Largest number of lines one diff may return. */
export const DIFF_MAX_LINES = 400;
/** Largest size in bytes one diff may return. */
export const DIFF_MAX_BYTES = 32 * 1024;
const CONTEXT_LINES = 3;
const MAX_MYERS_LINES = 2000;
const MAX_MYERS_CELLS = 1_000_000;

export type DiffAction = ChangePlanAction;

export interface TextDiffInput {
  readonly action: DiffAction;
  /** Relative path inside the workspace. Absolute paths are rejected. */
  readonly path: string;
  readonly beforeText: string | null;
  readonly afterText: string | null;
}

export interface TextDiffResult {
  readonly diff: string;
  readonly additions: number;
  readonly deletions: number;
  readonly diffTruncated: boolean;
}

interface SplitText {
  readonly lines: readonly string[];
  readonly endsWithNewline: boolean;
}

type OpKind = 'equal' | 'delete' | 'insert';

interface DiffOp {
  readonly kind: OpKind;
  readonly text: string;
  readonly oldIndex: number;
  readonly newIndex: number;
}

function relativePath(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new Error('Diff path must be a relative workspace path');
  }
  return normalized;
}

/** CRLF is normalized to LF so a Windows file diffs on content, not on line endings. */
function splitText(text: string): SplitText {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return { lines: [], endsWithNewline: true };
  }
  const endsWithNewline = normalized.endsWith('\n');
  const body = endsWithNewline ? normalized.slice(0, -1) : normalized;
  return { lines: body.split('\n'), endsWithNewline };
}

function replaceAllOps(
  a: readonly string[],
  b: readonly string[],
  aOffset: number,
  bOffset: number,
): DiffOp[] {
  const ops: DiffOp[] = [];
  for (let index = 0; index < a.length; index += 1) {
    ops.push({
      kind: 'delete',
      text: a[index] ?? '',
      oldIndex: aOffset + index,
      newIndex: bOffset,
    });
  }
  for (let index = 0; index < b.length; index += 1) {
    ops.push({
      kind: 'insert',
      text: b[index] ?? '',
      oldIndex: aOffset + a.length,
      newIndex: bOffset + index,
    });
  }
  return ops;
}

function myersCore(
  a: readonly string[],
  b: readonly string[],
  aOffset: number,
  bOffset: number,
): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) {
    return b.map((text, index) => ({
      kind: 'insert' as const,
      text,
      oldIndex: aOffset,
      newIndex: bOffset + index,
    }));
  }
  if (m === 0) {
    return a.map((text, index) => ({
      kind: 'delete' as const,
      text,
      oldIndex: aOffset + index,
      newIndex: bOffset,
    }));
  }
  if (n > MAX_MYERS_LINES || m > MAX_MYERS_LINES || n * m > MAX_MYERS_CELLS) {
    return replaceAllOps(a, b, aOffset, bOffset);
  }

  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      const down = v[offset + k - 1] ?? 0;
      const right = v[offset + k + 1] ?? 0;
      if (k === -d || (k !== d && down < right)) {
        x = right;
      } else {
        x = down + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }

  const reversed: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const previous = trace[d];
    if (!previous) {
      break;
    }
    const k = x - y;
    const down = previous[offset + k - 1] ?? 0;
    const right = previous[offset + k + 1] ?? 0;
    const prevK = k === -d || (k !== d && down < right) ? k + 1 : k - 1;
    const prevX = previous[offset + prevK] ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push({
        kind: 'equal',
        text: a[x] ?? '',
        oldIndex: aOffset + x,
        newIndex: bOffset + y,
      });
    }
    if (x === prevX) {
      y -= 1;
      reversed.push({
        kind: 'insert',
        text: b[y] ?? '',
        oldIndex: aOffset + x,
        newIndex: bOffset + y,
      });
    } else {
      x -= 1;
      reversed.push({
        kind: 'delete',
        text: a[x] ?? '',
        oldIndex: aOffset + x,
        newIndex: bOffset + y,
      });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push({
      kind: 'equal',
      text: a[x] ?? '',
      oldIndex: aOffset + x,
      newIndex: bOffset + y,
    });
  }
  return reversed.reverse();
}

function diffLineOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({
      kind: 'equal',
      text: a[index] ?? '',
      oldIndex: index,
      newIndex: index,
    });
  }
  const middle = myersCore(
    a.slice(prefix, a.length - suffix),
    b.slice(prefix, b.length - suffix),
    prefix,
    prefix,
  );
  ops.push(...middle);
  for (let index = a.length - suffix; index < a.length; index += 1) {
    ops.push({
      kind: 'equal',
      text: a[index] ?? '',
      oldIndex: index,
      newIndex: index + (b.length - a.length),
    });
  }
  return ops;
}

interface Hunk {
  readonly start: number;
  readonly end: number;
}

function buildHunks(ops: readonly DiffOp[]): Hunk[] {
  const included = ops.map(() => false);
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]?.kind === 'equal') {
      continue;
    }
    const from = Math.max(0, index - CONTEXT_LINES);
    const to = Math.min(ops.length - 1, index + CONTEXT_LINES);
    for (let mark = from; mark <= to; mark += 1) {
      included[mark] = true;
    }
  }
  const hunks: Hunk[] = [];
  let start = -1;
  for (let index = 0; index <= ops.length; index += 1) {
    const isIncluded = index < ops.length && included[index] === true;
    if (isIncluded && start === -1) {
      start = index;
    } else if (!isIncluded && start !== -1) {
      hunks.push({ start, end: index });
      start = -1;
    }
  }
  return hunks;
}

function formatRange(start: number, count: number): string {
  const displayStart = count === 0 ? start - 1 : start;
  return count === 1 ? `${displayStart}` : `${displayStart},${count}`;
}

/**
 * Builds a plain text unified diff between two texts without any external library. The output
 * has no colour and uses only the relative workspace path in its headers. A missing final
 * newline is marked with `\ No newline at end of file`. The diff text stops at 400 lines or
 * 32 KiB and sets `diffTruncated`; `additions` and `deletions` always count the full change.
 */
export function buildTextDiff(input: TextDiffInput): TextDiffResult {
  const path = relativePath(input.path);
  const beforeText = input.action === 'create' ? '' : (input.beforeText ?? '');
  const afterText = input.action === 'delete' ? '' : (input.afterText ?? '');
  const before = splitText(beforeText);
  const after = splitText(afterText);
  const ops = diffLineOps(before.lines, after.lines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === 'insert') {
      additions += 1;
    } else if (op.kind === 'delete') {
      deletions += 1;
    }
  }
  if (additions === 0 && deletions === 0) {
    return { diff: '', additions: 0, deletions: 0, diffTruncated: false };
  }

  const lines: string[] = [
    input.action === 'create' ? '--- /dev/null' : `--- a/${path}`,
    input.action === 'delete' ? '+++ /dev/null' : `+++ b/${path}`,
  ];
  const hunks = buildHunks(ops);
  let oldSeen = 0;
  let newSeen = 0;
  let cursor = 0;
  for (const hunk of hunks) {
    while (cursor < hunk.start) {
      const skipped = ops[cursor];
      if (skipped?.kind !== 'insert') {
        oldSeen += 1;
      }
      if (skipped?.kind !== 'delete') {
        newSeen += 1;
      }
      cursor += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let index = hunk.start; index < hunk.end; index += 1) {
      const op = ops[index];
      if (op?.kind !== 'insert') {
        oldCount += 1;
      }
      if (op?.kind !== 'delete') {
        newCount += 1;
      }
    }
    lines.push(
      `@@ -${formatRange(oldSeen + 1, oldCount)} +${formatRange(newSeen + 1, newCount)} @@`,
    );
    for (let index = hunk.start; index < hunk.end; index += 1) {
      const op = ops[index];
      if (!op) {
        continue;
      }
      const oldNoNewline =
        op.kind !== 'insert' && !before.endsWithNewline && op.oldIndex === before.lines.length - 1;
      const newNoNewline =
        op.kind !== 'delete' && !after.endsWithNewline && op.newIndex === after.lines.length - 1;
      if (op.kind === 'equal') {
        lines.push(` ${op.text}`);
      } else if (op.kind === 'delete') {
        lines.push(`-${op.text}`);
      } else {
        lines.push(`+${op.text}`);
      }
      if (oldNoNewline || newNoNewline) {
        lines.push('\\ No newline at end of file');
      }
      if (op.kind !== 'insert') {
        oldSeen += 1;
      }
      if (op.kind !== 'delete') {
        newSeen += 1;
      }
    }
  }

  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (kept.length >= DIFF_MAX_LINES) {
      break;
    }
    const encoded = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + encoded > DIFF_MAX_BYTES) {
      break;
    }
    kept.push(line);
    bytes += encoded;
  }
  const diffTruncated = kept.length < lines.length;
  return {
    diff: kept.join('\n'),
    additions,
    deletions,
    diffTruncated,
  };
}
