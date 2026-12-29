/* global Buffer, process, setTimeout */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { release as osRelease, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  acquireRecoveryGate,
  createFile,
  deleteFile,
  editFile,
  inspectFile,
  probe,
  readFile,
  requireFsSafe,
  runAfterDurableAttempting,
  writeRecoveryFile,
} from '../index.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const indexUrl = pathToFileURL(join(packageDir, 'index.js')).href;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-fs-safe-')));
  const root = join(base, 'workspace');
  const recovery = join(base, 'recovery');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'OUTSIDE');
  return {
    base,
    root,
    recovery,
    outside,
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function expectCode(fn, code) {
  let thrown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected error ${code}`);
  assert.ok(
    thrown.code === code ||
      new RegExp(`(^|[^a-z.])${code.replaceAll('.', '\\.')}:`).test(String(thrown.message)),
    `expected ${code}, got ${thrown.code ?? thrown.message}`,
  );
  return thrown;
}

// ---------------------------------------------------------------------------
// Batch A: Windows path rules (P1-P21), Unix special files (F1-F5), cleanup
// and recovery (T1-T7), recovery directory flush (R1-R6) and E1.
// ---------------------------------------------------------------------------

function winPathCase(t, paths, rootCode, recoveryCode) {
  if (!isWindows) {
    t.skip('Windows-only path validation');
    return;
  }
  const fx = fixture();
  try {
    for (const path of Array.isArray(paths) ? paths : [paths]) {
      expectCode(() => probe(path, fx.recovery), rootCode);
      expectCode(() => probe(fx.root, path), recoveryCode);
    }
  } finally {
    fx.cleanup();
  }
}

const WINDOWS_PATH_CASES = [
  ['P1', 'C:relative', 'path.absolute', 'recovery.invalid_dir'],
  ['P2', 'C:', 'path.absolute', 'recovery.invalid_dir'],
  ['P3', 'C:/work', 'path.absolute', 'recovery.invalid_dir'],
  ['P4', '\\\\server\\share', 'path.unc', 'path.unc'],
  ['P5', '\\\\?\\UNC\\server\\share', 'path.unc', 'path.unc'],
  ['P6', '\\\\?\\C:\\work', 'path.unc', 'path.unc'],
  ['P7', '\\\\.\\pipe\\name', 'path.unc', 'path.unc'],
  ['P8', '\\work', 'path.unc', 'path.unc'],
  ['P9', '/work', 'path.absolute', 'recovery.invalid_dir'],
  ['P10', 'C:\\work\\file:stream', 'path.invalid', 'path.invalid'],
  ['P11', 'C:\\work\\..\\secret', 'path.invalid', 'path.invalid'],
  ['P12', 'C:\\work\\\\sub', 'path.invalid', 'path.invalid'],
  ['P13', 'C:\\work\\', 'path.invalid', 'path.invalid'],
  ['P14', ['C:\\work ', 'C:\\work.'], 'path.invalid', 'path.invalid'],
  [
    'P15',
    ['C:\\CON', 'C:\\NUL.txt', 'C:\\COM1', 'C:\\CONIN$', 'C:\\CLOCK$', 'C:\\LPT9.log'],
    'path.invalid',
    'path.invalid',
  ],
  ['P16', 'C:\\work/sub', 'path.invalid', 'path.invalid'],
];

for (const [id, rawPath, rootCode, recoveryCode] of WINDOWS_PATH_CASES) {
  test(`${id} Windows path rule rejects ${JSON.stringify(rawPath)} with ${rootCode}/${recoveryCode}`, (t) => {
    winPathCase(t, rawPath, rootCode, recoveryCode);
  });
}

test('P17 an existing valid Windows local path passes probe', (t) => {
  if (!isWindows) {
    t.skip('Windows-only path validation');
    return;
  }
  const fx = fixture();
  try {
    mkdirSync(fx.recovery);
    const capability = probe(fx.root, fx.recovery);
    assert.equal(capability.flush, true);
    assert.equal(capability.platform, 'win32');
  } finally {
    fx.cleanup();
  }
});

test('P18 C:\\ drive root passes textual validation', (t) => {
  if (!isWindows) {
    t.skip('Windows-only path validation');
    return;
  }
  const native = requireFsSafe();
  assert.equal(typeof native.testValidateWindowsLocalAbsDir, 'function');
  assert.equal(native.testValidateWindowsLocalAbsDir('C:\\', 'workspace', 3), undefined);
  assert.equal(native.testValidateWindowsLocalAbsDir('C:\\', 'recovery', 3), undefined);
});

test('P19 drive type rule accepts only 2/3 and refuses 0,1,4,5,6 and lookup failure', (t) => {
  if (!isWindows) {
    t.skip('Windows-only path validation');
    return;
  }
  const native = requireFsSafe();
  for (const driveType of [null, 0, 1, 4, 5, 6]) {
    expectCode(
      () => native.testValidateWindowsLocalAbsDir('C:\\work', 'workspace', driveType),
      'workspace.root_invalid',
    );
    expectCode(
      () => native.testValidateWindowsLocalAbsDir('C:\\work', 'recovery', driveType),
      'recovery.invalid_dir',
    );
  }
  for (const driveType of [2, 3]) {
    assert.equal(
      native.testValidateWindowsLocalAbsDir('C:\\work', 'workspace', driveType),
      undefined,
    );
    assert.equal(
      native.testValidateWindowsLocalAbsDir('C:\\work', 'recovery', driveType),
      undefined,
    );
  }
});

test('P20 invalid Windows paths never touch disk or create entries in cwd', (t) => {
  if (!isWindows) {
    t.skip('Windows-only path validation');
    return;
  }
  const fx = fixture();
  const cwd = join(fx.base, 'cwd');
  mkdirSync(cwd);
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    expectCode(() => probe('C:relative', fx.recovery), 'path.absolute');
    expectCode(() => probe(fx.root, 'C:relative'), 'recovery.invalid_dir');
    expectCode(() => probe('C:\\work\\..\\secret', fx.recovery), 'path.invalid');
    expectCode(() => probe(fx.root, 'C:\\work\\..\\secret'), 'path.invalid');
    assert.deepEqual(readdirSync(cwd), []);
    assert.equal(existsSync(fx.recovery), false);
  } finally {
    process.chdir(previous);
    fx.cleanup();
  }
});

test('P21 Unix relative and .. directory paths are refused before any open or mkdir', (t) => {
  if (isWindows) {
    t.skip('Unix-only absolute directory rules');
    return;
  }
  const fx = fixture();
  const cwd = join(fx.base, 'cwd');
  mkdirSync(cwd);
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    expectCode(() => probe('relative-root', join(fx.base, 'rec-a')), 'workspace.root_invalid');
    expectCode(
      () => probe(`${fx.root}/../workspace`, join(fx.base, 'rec-b')),
      'workspace.root_invalid',
    );
    expectCode(() => probe(fx.root, 'relative-recovery'), 'recovery.invalid_dir');
    expectCode(() => probe(fx.root, `${fx.root}/../rec-c`), 'recovery.invalid_dir');
    assert.deepEqual(readdirSync(cwd), []);
    assert.equal(existsSync(join(cwd, 'relative-root')), false);
    assert.equal(existsSync(join(cwd, 'relative-recovery')), false);
    assert.equal(existsSync(join(fx.base, 'rec-a')), false);
    assert.equal(existsSync(join(fx.base, 'rec-b')), false);
    assert.equal(existsSync(join(fx.base, 'rec-c')), false);
  } finally {
    process.chdir(previous);
    fx.cleanup();
  }
});

test('F1 FIFO is refused with file.not_file in a child process without blocking', (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only FIFO test');
    return;
  }
  const fx = fixture();
  try {
    const childCode = `
      import { execFileSync } from 'node:child_process';
      const mod = await import(process.env.FS_SAFE_INDEX);
      execFileSync('mkfifo', [process.env.FS_SAFE_FIFO]);
      const root = process.env.FS_SAFE_ROOT;
      const calls = {
        read: () => mod.readFile(root, 'pipe'),
        inspect: () => mod.inspectFile(root, 'pipe'),
        edit: () => mod.editFile(root, 'pipe', 'NEW', 'a'.repeat(64)),
        del: () => mod.deleteFile(root, 'pipe', 'a'.repeat(64)),
      };
      const out = {};
      for (const [key, fn] of Object.entries(calls)) {
        try { fn(); out[key] = 'OK'; } catch (error) { out[key] = String(error.message).split(':')[0]; }
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const started = Date.now();
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: {
        ...process.env,
        FS_SAFE_INDEX: indexUrl,
        FS_SAFE_ROOT: fx.root,
        FS_SAFE_FIFO: join(fx.root, 'pipe'),
      },
      encoding: 'utf8',
      timeout: 2000,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.error, undefined, `child timed out or failed: ${result.error?.code}`);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      read: 'file.not_file',
      inspect: 'file.not_file',
      edit: 'file.not_file',
      del: 'file.not_file',
    });
    assert.ok(elapsed < 1000, `FIFO calls took ${elapsed}ms`);
  } finally {
    fx.cleanup();
  }
});

test('F2 FIFO is refused with file.not_file on the main Node thread without freezing', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only FIFO test');
    return;
  }
  const fx = fixture();
  try {
    execFileSync('mkfifo', [join(fx.root, 'pipe')]);
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 0);
    const started = Date.now();
    expectCode(() => readFile(fx.root, 'pipe'), 'file.not_file');
    expectCode(() => inspectFile(fx.root, 'pipe'), 'file.not_file');
    expectCode(() => editFile(fx.root, 'pipe', 'NEW', 'a'.repeat(64)), 'file.not_file');
    expectCode(() => deleteFile(fx.root, 'pipe', 'a'.repeat(64)), 'file.not_file');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `FIFO calls took ${elapsed}ms`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    assert.equal(timerFired, true);
  } finally {
    fx.cleanup();
  }
});

test('F3 Unix socket is refused with file.not_file', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only Unix socket test');
    return;
  }
  const fx = fixture();
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const net=require('net');const s=net.createServer();s.listen(process.env.FS_SAFE_SOCK,()=>process.stdout.write('READY'));setInterval(()=>{},1000);",
    ],
    {
      env: { ...process.env, FS_SAFE_SOCK: join(fx.root, 'sock') },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  try {
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    const deadline = Date.now() + 5000;
    while (!out.includes('READY') && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    assert.match(out, /READY/);
    expectCode(() => readFile(fx.root, 'sock'), 'file.not_file');
    expectCode(() => inspectFile(fx.root, 'sock'), 'file.not_file');
    expectCode(() => editFile(fx.root, 'sock', 'NEW', 'a'.repeat(64)), 'file.not_file');
    expectCode(() => deleteFile(fx.root, 'sock', 'a'.repeat(64)), 'file.not_file');
  } finally {
    const exited = once(child, 'exit').catch(() => {});
    child.kill();
    await exited;
    fx.cleanup();
  }
});

test('F4 character device is refused with file.not_file when it can be created unprivileged', (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only special file test');
    return;
  }
  const fx = fixture();
  try {
    const device = join(fx.root, 'nullish');
    const made = spawnSync('mknod', [device, 'c', '1', '3'], { encoding: 'utf8' });
    if (made.error || made.status !== 0) {
      t.skip(
        `mknod unavailable or not permitted (${made.error?.code ?? `exit ${made.status}`}): ${(made.stderr || '').trim()}`,
      );
      return;
    }
    expectCode(() => readFile(fx.root, 'nullish'), 'file.not_file');
    expectCode(() => inspectFile(fx.root, 'nullish'), 'file.not_file');
    expectCode(() => editFile(fx.root, 'nullish', 'NEW', 'a'.repeat(64)), 'file.not_file');
    expectCode(() => deleteFile(fx.root, 'nullish', 'a'.repeat(64)), 'file.not_file');
  } finally {
    fx.cleanup();
  }
});

test('F5 regular file CRUD still works', () => {
  const fx = fixture();
  try {
    const created = createFile(fx.root, 'regular.txt', 'ONE');
    assert.equal(readFile(fx.root, 'regular.txt').content, 'ONE');
    const edited = editFile(fx.root, 'regular.txt', 'TWO', created.hash);
    assert.equal(readFile(fx.root, 'regular.txt').content, 'TWO');
    assert.equal(deleteFile(fx.root, 'regular.txt', edited.hash), true);
    expectCode(() => readFile(fx.root, 'regular.txt'), 'file.not_found');
  } finally {
    fx.cleanup();
  }
});

test('T1 Windows: failure after temp creation in edit_file leaves no temp file and keeps target', (t) => {
  if (!isWindows) {
    t.skip('Windows-only temp metadata injection');
    return;
  }
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_TEMP_META'] = '1';
  try {
    createFile(fx.root, 'target.txt', 'KEEP');
    expectCode(() => editFile(fx.root, 'target.txt', 'NEW', sha256('KEEP')), 'file.unreadable');
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_TEMP_META'];
  }
  try {
    assert.equal(readFileSync(join(fx.root, 'target.txt'), 'utf8'), 'KEEP');
    assert.equal(
      readdirSync(fx.root).some((name) => name.startsWith('.penguin-fs-tmp-')),
      false,
    );
  } finally {
    fx.cleanup();
  }
});

test('T2 create_file failure after creation removes the new file and returns the original error', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN'] = '1';
  try {
    expectCode(() => createFile(fx.root, 'new.txt', 'X'), 'file.write_failed');
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN'];
  }
  try {
    assert.equal(existsSync(join(fx.root, 'new.txt')), false);
    assert.deepEqual(readdirSync(fx.root), []);
  } finally {
    fx.cleanup();
  }
});

test('T3 cleanup failure is reported as cleanup.failed with the original error code', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN'] = '1';
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'] = '1';
  let thrown;
  try {
    thrown = expectCode(() => createFile(fx.root, 'clean.txt', 'X'), 'cleanup.failed');
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CREATE_AFTER_OPEN'];
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'];
  }
  try {
    assert.match(String(thrown.message), /file\.write_failed/);
  } finally {
    fx.cleanup();
  }
});

test('T4 recovery directory flush failure removes the matching file and reports flush.failed', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'] = 'chg_t4.snapshot';
  try {
    expectCode(
      () => writeRecoveryFile(fx.recovery, 'chg_t4.snapshot', Buffer.from('S')),
      'flush.failed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'];
  }
  try {
    assert.equal(existsSync(join(fx.recovery, 'chg_t4.snapshot')), false);
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'] = 'chg_t4b.snapshot';
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'] = '1';
    let thrown;
    try {
      thrown = expectCode(
        () => writeRecoveryFile(fx.recovery, 'chg_t4b.snapshot', Buffer.from('S')),
        'cleanup.failed',
      );
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'];
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'];
    }
    assert.match(String(thrown.message), /flush\.failed/);
  } finally {
    fx.cleanup();
  }
});

test('T5 verify failure with matching identity removes the file and returns recovery.verify_failed', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY'] = 'chg_t5.snapshot';
  try {
    expectCode(
      () => writeRecoveryFile(fx.recovery, 'chg_t5.snapshot', Buffer.from('S')),
      'recovery.verify_failed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY'];
  }
  try {
    assert.equal(existsSync(join(fx.recovery, 'chg_t5.snapshot')), false);
  } finally {
    fx.cleanup();
  }
});

test('T6 verify failure after another writer replaced the file keeps it and returns cleanup.skipped_changed', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY'] = 'chg_t6.snapshot';
  try {
    expectCode(
      () => writeRecoveryFile(fx.recovery, 'chg_t6.snapshot', Buffer.from('S')),
      'cleanup.skipped_changed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY'];
  }
  try {
    assert.equal(existsSync(join(fx.recovery, 'chg_t6.snapshot')), true);
    assert.equal(
      readFileSync(join(fx.recovery, 'chg_t6.snapshot'), 'utf8'),
      'REPLACED-BY-OTHER-WRITER',
    );
  } finally {
    fx.cleanup();
  }
});

test('T7 callback exception keeps all durable files, releases the lock and reaches the caller', () => {
  const fx = fixture();
  let thrown;
  try {
    try {
      runAfterDurableAttempting(
        {
          root: fx.root,
          recoveryDir: fx.recovery,
          changeId: 'chg_t7',
          snapshot: 'S',
          prepared: 'P',
          attempting: 'A',
        },
        () => {
          throw new Error('CALLBACK_BOOM');
        },
      );
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, 'expected the callback exception to reach the caller');
    assert.match(String(thrown.message), /CALLBACK_BOOM/);
    assert.equal(readFileSync(join(fx.recovery, 'chg_t7.snapshot'), 'utf8'), 'S');
    assert.equal(readFileSync(join(fx.recovery, 'chg_t7.prepared'), 'utf8'), 'P');
    assert.equal(readFileSync(join(fx.recovery, 'chg_t7.attempting'), 'utf8'), 'A');
    const gate = acquireRecoveryGate(fx.recovery);
    gate.release();
  } finally {
    fx.cleanup();
  }
});

test('T8 prepared failure with failing cleanup returns cleanup.failed and keeps snapshot and partial detail', (t) => {
  if (!isWindows) {
    t.skip(
      'Unix FAIL_CLEANUP also fails the preceding snapshot close, so the prepared stage is never reached',
    );
    return;
  }
  const fx = fixture();
  let calls = 0;
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'] = 'chg_t8.prepared';
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'] = '1';
  let thrown;
  try {
    thrown = expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_t8',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'cleanup.failed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'];
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'];
  }
  try {
    assert.equal(thrown.code, 'cleanup.failed');
    const message = String(thrown.message);
    assert.match(message, /^(cleanup\.failed|recovery\.partial): /);
    const body = message.replace(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+:\s*/, '');
    assert.ok(
      body.startsWith('recovery.partial: durable stages [snapshot]; prepared failed with cleanup.failed: '),
      `unexpected message: ${message}`,
    );
    assert.deepEqual(thrown.recoveryPartial, {
      durableStages: ['snapshot'],
      failedStage: 'prepared',
      failedCode: 'cleanup.failed',
    });
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(fx.recovery, 'chg_t8.snapshot'), 'utf8'), 'S');
    // The injected cleanup failure prevents removal of the failed prepared file, and reports
    // that fact instead of claiming a clean rollback. The attempting stage is never created.
    assert.equal(existsSync(join(fx.recovery, 'chg_t8.prepared')), true);
    assert.equal(existsSync(join(fx.recovery, 'chg_t8.attempting')), false);
  } finally {
    fx.cleanup();
  }
});

test('T9 attempting failure with failing cleanup returns cleanup.failed and keeps snapshot and prepared', (t) => {
  if (!isWindows) {
    t.skip(
      'Unix FAIL_CLEANUP also fails the preceding snapshot close, so the attempting stage is never reached',
    );
    return;
  }
  const fx = fixture();
  let calls = 0;
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'] = 'chg_t9.attempting';
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'] = '1';
  let thrown;
  try {
    thrown = expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_t9',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'cleanup.failed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'];
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'];
  }
  try {
    assert.equal(thrown.code, 'cleanup.failed');
    const message = String(thrown.message);
    const body = message.replace(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+:\s*/, '');
    assert.ok(
      body.startsWith(
        'recovery.partial: durable stages [snapshot, prepared]; attempting failed with cleanup.failed: ',
      ),
      `unexpected message: ${message}`,
    );
    assert.deepEqual(thrown.recoveryPartial, {
      durableStages: ['snapshot', 'prepared'],
      failedStage: 'attempting',
      failedCode: 'cleanup.failed',
    });
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(fx.recovery, 'chg_t9.snapshot'), 'utf8'), 'S');
    assert.equal(readFileSync(join(fx.recovery, 'chg_t9.prepared'), 'utf8'), 'P');
    assert.equal(existsSync(join(fx.recovery, 'chg_t9.attempting')), true);
  } finally {
    fx.cleanup();
  }
});

test('T10 verify failure after replacement during prepared returns cleanup.skipped_changed', () => {
  const fx = fixture();
  let calls = 0;
  process.env['PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY'] = 'chg_t10.prepared';
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY'] = 'chg_t10.prepared';
  let thrown;
  try {
    thrown = expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_t10',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'cleanup.skipped_changed',
    );
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_REPLACE_BEFORE_VERIFY'];
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_VERIFY'];
  }
  try {
    assert.equal(thrown.code, 'cleanup.skipped_changed');
    const message = String(thrown.message);
    const body = message.replace(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+:\s*/, '');
    assert.ok(
      body.startsWith(
        'recovery.partial: durable stages [snapshot]; prepared failed with cleanup.skipped_changed: ',
      ),
      `unexpected message: ${message}`,
    );
    assert.deepEqual(thrown.recoveryPartial, {
      durableStages: ['snapshot'],
      failedStage: 'prepared',
      failedCode: 'cleanup.skipped_changed',
    });
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(fx.recovery, 'chg_t10.snapshot'), 'utf8'), 'S');
    assert.equal(
      readFileSync(join(fx.recovery, 'chg_t10.prepared'), 'utf8'),
      'REPLACED-BY-OTHER-WRITER',
    );
    assert.equal(existsSync(join(fx.recovery, 'chg_t10.attempting')), false);
  } finally {
    fx.cleanup();
  }
});

test('R1 parent directory flush failure refuses probe and removes the new empty recovery directory', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_PARENT_FLUSH'] = '1';
  try {
    expectCode(() => probe(fx.root, fx.recovery), 'flush.failed');
    assert.equal(existsSync(fx.recovery), false);
    let calls = 0;
    expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_r1',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'flush.failed',
    );
    assert.equal(calls, 0);
    assert.equal(existsSync(fx.recovery), false);
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_PARENT_FLUSH'];
    fx.cleanup();
  }
});

test('R2 snapshot directory flush failure removes snapshot and skips the callback', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'] = 'chg_r2.snapshot';
  try {
    let calls = 0;
    expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_r2',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'flush.failed',
    );
    assert.equal(calls, 0);
    assert.equal(existsSync(join(fx.recovery, 'chg_r2.snapshot')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_r2.prepared')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_r2.attempting')), false);
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'];
    fx.cleanup();
  }
});

test('R3 prepared failure after durable snapshot returns recovery.partial and keeps snapshot', () => {
  const fx = fixture();
  try {
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'] = 'chg_r3.prepared';
    try {
      let calls = 0;
      const thrown = expectCode(
        () =>
          runAfterDurableAttempting(
            {
              root: fx.root,
              recoveryDir: fx.recovery,
              changeId: 'chg_r3',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              calls += 1;
            },
          ),
        'recovery.partial',
      );
      assert.match(String(thrown.message), /snapshot/);
      assert.equal(calls, 0);
      assert.equal(readFileSync(join(fx.recovery, 'chg_r3.snapshot'), 'utf8'), 'S');
      assert.equal(existsSync(join(fx.recovery, 'chg_r3.prepared')), false);
      assert.equal(existsSync(join(fx.recovery, 'chg_r3.attempting')), false);
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'];
    }
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH'] = 'chg_r3b.prepared';
    try {
      let calls = 0;
      const thrown = expectCode(
        () =>
          runAfterDurableAttempting(
            {
              root: fx.root,
              recoveryDir: fx.recovery,
              changeId: 'chg_r3b',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              calls += 1;
            },
          ),
        'recovery.partial',
      );
      assert.match(String(thrown.message), /snapshot/);
      assert.equal(calls, 0);
      assert.equal(readFileSync(join(fx.recovery, 'chg_r3b.snapshot'), 'utf8'), 'S');
      assert.equal(existsSync(join(fx.recovery, 'chg_r3b.prepared')), false);
      assert.equal(existsSync(join(fx.recovery, 'chg_r3b.attempting')), false);
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH'];
    }
  } finally {
    fx.cleanup();
  }
});

test('R4 attempting failure after snapshot and prepared returns recovery.partial and keeps both', () => {
  const fx = fixture();
  try {
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'] = 'chg_r4.attempting';
    try {
      let calls = 0;
      expectCode(
        () =>
          runAfterDurableAttempting(
            {
              root: fx.root,
              recoveryDir: fx.recovery,
              changeId: 'chg_r4',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              calls += 1;
            },
          ),
        'recovery.partial',
      );
      assert.equal(calls, 0);
      assert.equal(readFileSync(join(fx.recovery, 'chg_r4.snapshot'), 'utf8'), 'S');
      assert.equal(readFileSync(join(fx.recovery, 'chg_r4.prepared'), 'utf8'), 'P');
      assert.equal(existsSync(join(fx.recovery, 'chg_r4.attempting')), false);
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'];
    }
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'] = 'chg_r4b.attempting';
    try {
      let calls = 0;
      expectCode(
        () =>
          runAfterDurableAttempting(
            {
              root: fx.root,
              recoveryDir: fx.recovery,
              changeId: 'chg_r4b',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              calls += 1;
            },
          ),
        'recovery.partial',
      );
      assert.equal(calls, 0);
      assert.equal(readFileSync(join(fx.recovery, 'chg_r4b.snapshot'), 'utf8'), 'S');
      assert.equal(readFileSync(join(fx.recovery, 'chg_r4b.prepared'), 'utf8'), 'P');
      assert.equal(existsSync(join(fx.recovery, 'chg_r4b.attempting')), false);
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_DIR_FLUSH'];
    }
  } finally {
    fx.cleanup();
  }
});

test('R5 attempting file flush failure removes attempting and returns flush.failed', () => {
  const fx = fixture();
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH'] = 'chg_r5.attempting';
  try {
    let calls = 0;
    expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_r5',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'flush.failed',
    );
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(fx.recovery, 'chg_r5.snapshot'), 'utf8'), 'S');
    assert.equal(readFileSync(join(fx.recovery, 'chg_r5.prepared'), 'utf8'), 'P');
    assert.equal(existsSync(join(fx.recovery, 'chg_r5.attempting')), false);
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_FILE_FLUSH'];
    fx.cleanup();
  }
});

test('R6 missing parent of recovery directory fails clearly without creating parents', () => {
  const fx = fixture();
  const missingParent = join(fx.base, 'missing-parent');
  const target = join(missingParent, 'recovery');
  try {
    expectCode(() => probe(fx.root, target), 'recovery.dir_failed');
    assert.equal(existsSync(missingParent), false);
  } finally {
    fx.cleanup();
  }
});

test('E1 Windows: probe with a new recovery directory records the real parent-flush result', (t) => {
  if (!isWindows) {
    t.skip('Windows-only E1 capability probe');
    return;
  }
  const fx = fixture();
  const release = osRelease();
  try {
    try {
      const capability = probe(fx.root, fx.recovery);
      // eslint-disable-next-line no-console
      console.log(
        `E1 RESULT ok release=${release} path=${fx.recovery} flush=${capability.flush}`,
      );
      assert.equal(capability.flush, true);
      assert.equal(existsSync(fx.recovery), true);
    } catch (error) {
      const code = String(error.message).split(':')[0];
      // eslint-disable-next-line no-console
      console.log(
        `E1 RESULT refused release=${release} path=${fx.recovery} code=${code} message=${error.message}`,
      );
      assert.ok(
        ['flush.failed', 'flush.unsupported'].includes(code),
        `unexpected E1 result: ${error.message}`,
      );
      assert.equal(existsSync(fx.recovery), false);
    }
  } finally {
    fx.cleanup();
  }
});
