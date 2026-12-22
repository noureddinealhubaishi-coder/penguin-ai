import { describe, expect, it } from 'vitest';
import { buildTextDiff, DIFF_MAX_BYTES, DIFF_MAX_LINES } from '../../apps/server/src/tools/diff';

describe('text diff', () => {
  it('builds a create diff from nothing to a new file', () => {
    const result = buildTextDiff({
      action: 'create',
      path: 'src/new.txt',
      beforeText: null,
      afterText: 'one\ntwo\n',
    });

    expect(result.additions).toBe(2);
    expect(result.deletions).toBe(0);
    expect(result.diffTruncated).toBe(false);
    expect(result.diff).toBe(
      ['--- /dev/null', '+++ b/src/new.txt', '@@ -0,0 +1,2 @@', '+one', '+two'].join('\n'),
    );
  });

  it('builds an edit diff with context lines and counts', () => {
    const result = buildTextDiff({
      action: 'edit',
      path: 'notes.txt',
      beforeText: 'a\nb\nc\n',
      afterText: 'a\nB\nc\n',
    });

    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(result.diff).toBe(
      ['--- a/notes.txt', '+++ b/notes.txt', '@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c'].join('\n'),
    );
  });

  it('builds a delete diff to an empty file', () => {
    const result = buildTextDiff({
      action: 'delete',
      path: 'old.txt',
      beforeText: 'x\ny\n',
      afterText: null,
    });

    expect(result.additions).toBe(0);
    expect(result.deletions).toBe(2);
    expect(result.diff).toBe(
      ['--- a/old.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-x', '-y'].join('\n'),
    );
  });

  it('marks a line with no final newline', () => {
    const result = buildTextDiff({
      action: 'edit',
      path: 'file.txt',
      beforeText: 'a\nb',
      afterText: 'a\nb\nc',
    });

    expect(result.diff).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -1,2 +1,3 @@',
        ' a',
        ' b',
        '\\ No newline at end of file',
        '+c',
        '\\ No newline at end of file',
      ].join('\n'),
    );
  });

  it('handles CRLF input without carriage returns in the diff', () => {
    const result = buildTextDiff({
      action: 'edit',
      path: 'win.txt',
      beforeText: 'one\r\ntwo\r\n',
      afterText: 'one\r\nTWO\r\n',
    });

    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(result.diff).toContain('-two');
    expect(result.diff).toContain('+TWO');
    expect(result.diff).not.toContain('\r');
  });

  it('keeps Arabic text unchanged', () => {
    const result = buildTextDiff({
      action: 'edit',
      path: 'docs/ar.txt',
      beforeText: 'مرحبا\n',
      afterText: 'مرحبا\nعالم\n',
    });

    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(0);
    expect(result.diff).toContain('+عالم');
    expect(result.diff).toContain(' مرحبا');
  });

  it('returns an empty diff for identical texts', () => {
    const result = buildTextDiff({
      action: 'edit',
      path: 'same.txt',
      beforeText: 'same\ntext\n',
      afterText: 'same\ntext\n',
    });

    expect(result).toEqual({ diff: '', additions: 0, deletions: 0, diffTruncated: false });
  });

  it('truncates at 400 lines and keeps full counts', () => {
    const lines = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`);
    const result = buildTextDiff({
      action: 'create',
      path: 'big.txt',
      beforeText: null,
      afterText: `${lines.join('\n')}\n`,
    });

    expect(result.additions).toBe(500);
    expect(result.deletions).toBe(0);
    expect(result.diffTruncated).toBe(true);
    expect(result.diff.split('\n')).toHaveLength(DIFF_MAX_LINES);
  });

  it('truncates at 32 KiB before the line limit', () => {
    const lines = Array.from({ length: 300 }, () => 'a'.repeat(300));
    const result = buildTextDiff({
      action: 'create',
      path: 'wide.txt',
      beforeText: null,
      afterText: `${lines.join('\n')}\n`,
    });

    expect(result.additions).toBe(300);
    expect(result.diffTruncated).toBe(true);
    expect(Buffer.byteLength(result.diff, 'utf8')).toBeLessThanOrEqual(DIFF_MAX_BYTES);
    expect(result.diff.split('\n').length).toBeLessThan(203);
  });

  it('rejects an absolute path', () => {
    expect(() =>
      buildTextDiff({
        action: 'create',
        path: '/tmp/file.txt',
        beforeText: null,
        afterText: 'x\n',
      }),
    ).toThrow('Diff path must be a relative workspace path');
    expect(() =>
      buildTextDiff({
        action: 'create',
        path: 'C:\\temp\\file.txt',
        beforeText: null,
        afterText: 'x\n',
      }),
    ).toThrow('Diff path must be a relative workspace path');
  });
});
