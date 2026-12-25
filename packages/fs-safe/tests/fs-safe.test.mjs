/* global Buffer, process, setTimeout */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  copyFileSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  acquireRecoveryGate,
  claimRecovering,
  createFile,
  deleteFile,
  editFile,
  inspectFile,
  probe,
  readFile,
  recoveryCapBytes,
  recoveryUsage,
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

test('probe succeeds and creates a private recovery directory', () => {
  const fx = fixture();
  try {
    const capability = probe(fx.root, fx.recovery);
    assert.equal(capability.flush, true);
    assert.equal(capability.platform, isWindows ? 'win32' : process.platform);
    if (!isWindows) {
      assert.equal(statSync(fx.recovery).mode & 0o777, 0o700);
    }
  } finally {
    fx.cleanup();
  }
});

test('create, inspect, read, edit and delete work through the native module', () => {
  const fx = fixture();
  try {
    const initial = 'hello world\n';
    const created = createFile(fx.root, 'a.txt', initial);
    assert.equal(created.hash, sha256(initial));
    assert.equal(created.size, Buffer.byteLength(initial));
    assert.ok(created.id.length > 0);
    assert.equal(readFileSync(join(fx.root, 'a.txt'), 'utf8'), initial);
    if (!isWindows) {
      assert.equal(created.mode, 0o600);
      assert.equal(statSync(join(fx.root, 'a.txt')).mode & 0o777, 0o600);
    }

    const inspected = inspectFile(fx.root, 'a.txt');
    assert.equal(inspected.hash, created.hash);
    assert.ok(inspected.content === undefined || inspected.content === null);
    const read = readFile(fx.root, 'a.txt');
    assert.equal(read.content, initial);
    assert.equal(read.hash, created.hash);
    assert.equal(read.id, created.id);

    expectCode(() => createFile(fx.root, 'a.txt', 'replace'), 'file.exists');
    assert.equal(readFileSync(join(fx.root, 'a.txt'), 'utf8'), initial);

    const updated = 'hello native\n';
    const edited = editFile(fx.root, 'a.txt', updated, created.hash);
    assert.equal(edited.hash, sha256(updated));
    assert.equal(edited.size, Buffer.byteLength(updated));
    assert.equal(readFileSync(join(fx.root, 'a.txt'), 'utf8'), updated);
    assert.equal(readFile(fx.root, 'a.txt').content, updated);

    expectCode(() => editFile(fx.root, 'a.txt', 'stale', created.hash), 'file.changed_conflict');
    assert.equal(readFileSync(join(fx.root, 'a.txt'), 'utf8'), updated);

    const removed = deleteFile(fx.root, 'a.txt', edited.hash);
    assert.equal(removed, true);
    assert.equal(existsSync(join(fx.root, 'a.txt')), false);
    expectCode(() => readFile(fx.root, 'a.txt'), 'file.not_found');

    mkdirSync(join(fx.root, 'sub'));
    createFile(fx.root, 'sub/b.txt', 'nested');
    assert.equal(readFile(fx.root, 'sub/b.txt').content, 'nested');

    expectCode(() => readFile(fx.root, 'a.txt', 2), 'file.not_found');
    writeFileSync(join(fx.root, 'large.txt'), '12345');
    expectCode(() => readFile(fx.root, 'large.txt', 2), 'file.too_large');
    writeFileSync(join(fx.root, 'raw.bin'), Buffer.from([0xff, 0xfe, 0x00]));
    expectCode(() => readFile(fx.root, 'raw.bin'), 'file.binary');
  } finally {
    fx.cleanup();
  }
});

test('path validation rejects traversal, absolute paths and separators', () => {
  const fx = fixture();
  try {
    expectCode(() => createFile(fx.root, '../outside/escape.txt', 'x'), 'path.traversal');
    expectCode(() => createFile(fx.root, '/etc/escape.txt', 'x'), 'path.absolute');
    expectCode(() => createFile(fx.root, 'sub\\escape.txt', 'x'), 'path.invalid');
    expectCode(() => createFile(fx.root, 'C:/escape.txt', 'x'), 'path.invalid');
    assert.equal(readFileSync(join(fx.outside, 'keep.txt'), 'utf8'), 'OUTSIDE');
    assert.equal(existsSync(join(fx.outside, 'escape.txt')), false);
  } finally {
    fx.cleanup();
  }
});

test('rejects symlinks and Windows junctions and never touches outside files', () => {
  const fx = fixture();
  let junction = '';
  try {
    if (isWindows) {
      junction = join(fx.root, 'link');
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', junction, fx.outside], { stdio: 'ignore' });
      expectCode(() => createFile(fx.root, 'link/new.txt', 'NOPE'), 'path.junction');
      expectCode(
        () => editFile(fx.root, 'link/keep.txt', 'NOPE', sha256('OUTSIDE')),
        'path.junction',
      );
      expectCode(() => deleteFile(fx.root, 'link/keep.txt', sha256('OUTSIDE')), 'path.junction');
      expectCode(() => readFile(fx.root, 'link/keep.txt'), 'path.junction');
    } else {
      junction = join(fx.root, 'link');
      symlinkSync(fx.outside, junction);
      expectCode(() => createFile(fx.root, 'link/new.txt', 'NOPE'), 'path.symlink');
      expectCode(
        () => editFile(fx.root, 'link/keep.txt', 'NOPE', sha256('OUTSIDE')),
        'path.symlink',
      );
      expectCode(() => deleteFile(fx.root, 'link/keep.txt', sha256('OUTSIDE')), 'path.symlink');
      expectCode(() => readFile(fx.root, 'link/keep.txt'), 'path.symlink');
      symlinkSync(join(fx.outside, 'keep.txt'), join(fx.root, 'file-link'));
      expectCode(() => readFile(fx.root, 'file-link'), 'path.symlink');
    }
    assert.equal(readFileSync(join(fx.outside, 'keep.txt'), 'utf8'), 'OUTSIDE');
    assert.equal(existsSync(join(fx.outside, 'new.txt')), false);
  } finally {
    if (junction) {
      try {
        rmdirSync(junction);
      } catch {
        // The link may already be gone on cleanup.
      }
    }
    fx.cleanup();
  }
});

test('concurrent external modification is detected before edit and delete', () => {
  const fx = fixture();
  try {
    const created = createFile(fx.root, 'doc.txt', 'planned');
    writeFileSync(join(fx.root, 'doc.txt'), 'external change');
    expectCode(
      () => editFile(fx.root, 'doc.txt', 'overwrite', created.hash),
      'file.changed_conflict',
    );
    assert.equal(readFileSync(join(fx.root, 'doc.txt'), 'utf8'), 'external change');
    expectCode(() => deleteFile(fx.root, 'doc.txt', created.hash), 'file.changed_conflict');
    assert.equal(readFileSync(join(fx.root, 'doc.txt'), 'utf8'), 'external change');
  } finally {
    fx.cleanup();
  }
});

test('recovery files are exclusive, private and limited to 64 MiB', () => {
  const fx = fixture();
  try {
    assert.equal(recoveryCapBytes(), 64 * 1024 * 1024);
    const first = writeRecoveryFile(fx.recovery, 'chg_1.snapshot', Buffer.from('SNAP'));
    assert.equal(first.hash, sha256('SNAP'));
    if (!isWindows) {
      assert.equal(statSync(join(fx.recovery, 'chg_1.snapshot')).mode & 0o777, 0o600);
    }
    expectCode(
      () => writeRecoveryFile(fx.recovery, 'chg_1.snapshot', Buffer.from('REPLACE')),
      'recovery.exists',
    );
    assert.equal(readFileSync(join(fx.recovery, 'chg_1.snapshot'), 'utf8'), 'SNAP');

    const big = openSync(join(fx.recovery, 'big.bin'), 'w');
    ftruncateSync(big, 64 * 1024 * 1024);
    closeSync(big);
    expectCode(
      () => writeRecoveryFile(fx.recovery, 'chg_2.attempting', Buffer.from('NEW')),
      'recovery.cap_exceeded',
    );
    assert.equal(existsSync(join(fx.recovery, 'chg_2.attempting')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_1.snapshot')), true);
    assert.ok(recoveryUsage(fx.recovery).bytes >= 64 * 1024 * 1024);
  } finally {
    fx.cleanup();
  }
});

test('claimRecovering never replaces an existing recovering file', () => {
  const fx = fixture();
  try {
    writeRecoveryFile(fx.recovery, 'chg_3.intent', Buffer.from('INTENT'));
    claimRecovering(fx.recovery, 'chg_3');
    assert.equal(existsSync(join(fx.recovery, 'chg_3.intent')), false);
    assert.equal(readFileSync(join(fx.recovery, 'chg_3.recovering'), 'utf8'), 'INTENT');
    expectCode(() => claimRecovering(fx.recovery, 'chg_3'), 'recovery.intent_missing');

    writeRecoveryFile(fx.recovery, 'chg_4.recovering', Buffer.from('EXISTING'));
    writeRecoveryFile(fx.recovery, 'chg_4.intent', Buffer.from('NEW'));
    expectCode(() => claimRecovering(fx.recovery, 'chg_4'), 'recovery.already_claimed');
    assert.equal(readFileSync(join(fx.recovery, 'chg_4.recovering'), 'utf8'), 'EXISTING');
    assert.equal(readFileSync(join(fx.recovery, 'chg_4.intent'), 'utf8'), 'NEW');
  } finally {
    fx.cleanup();
  }
});

test('the recovery gate is exclusive across processes and is released when the owner dies', async () => {
  const fx = fixture();
  const gate = acquireRecoveryGate(fx.recovery);
  const childCode = `
    const mod = await import(process.env.FS_SAFE_INDEX);
    try {
      mod.acquireRecoveryGate(process.env.FS_SAFE_RECOVERY);
      process.stdout.write('ACQUIRED');
    } catch (error) {
      process.stdout.write(String(error.message));
    }
  `;
  try {
    const whileHeld = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, FS_SAFE_INDEX: indexUrl, FS_SAFE_RECOVERY: fx.recovery },
      encoding: 'utf8',
    });
    assert.equal(whileHeld.status, 0);
    assert.match(whileHeld.stdout, /lock\.busy:/);
    gate.release();

    const holderCode = `
      const mod = await import(process.env.FS_SAFE_INDEX);
      const gate = mod.acquireRecoveryGate(process.env.FS_SAFE_RECOVERY);
      process.stdout.write('LOCKED\\n');
      setInterval(() => {}, 1000);
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderCode], {
      env: { ...process.env, FS_SAFE_INDEX: indexUrl, FS_SAFE_RECOVERY: fx.recovery },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    holder.stdout.setEncoding('utf8');
    holder.stdout.on('data', (chunk) => {
      output += chunk;
    });
    const deadline = Date.now() + 10_000;
    while (!output.includes('LOCKED') && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    assert.match(output, /LOCKED/);
    expectCode(() => acquireRecoveryGate(fx.recovery), 'lock.busy');
    holder.kill();
    await once(holder, 'exit');
    const recovered = acquireRecoveryGate(fx.recovery);
    recovered.release();
    const again = acquireRecoveryGate(fx.recovery);
    again.release();
  } finally {
    try {
      gate.release();
    } catch {
      // Already released.
    }
    fx.cleanup();
  }
});

test('runAfterDurableAttempting writes durable state before the callback and refuses on flush failure', () => {
  const fx = fixture();
  try {
    let calls = 0;
    runAfterDurableAttempting(
      {
        root: fx.root,
        recoveryDir: fx.recovery,
        changeId: 'chg_order',
        snapshot: 'SNAPSHOT',
        prepared: 'PREPARED',
        attempting: 'ATTEMPTING',
      },
      (native) => {
        calls += 1;
        assert.equal(readFileSync(join(fx.recovery, 'chg_order.snapshot'), 'utf8'), 'SNAPSHOT');
        assert.equal(readFileSync(join(fx.recovery, 'chg_order.prepared'), 'utf8'), 'PREPARED');
        assert.equal(readFileSync(join(fx.recovery, 'chg_order.attempting'), 'utf8'), 'ATTEMPTING');
        native.createFile(fx.root, 'ordered.txt', 'written');
      },
    );
    assert.equal(calls, 1);
    assert.equal(readFileSync(join(fx.root, 'ordered.txt'), 'utf8'), 'written');

    const before = readFileSync(join(fx.root, 'ordered.txt'), 'utf8');
    process.env['PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH'] = '1';
    try {
      let failedCalls = 0;
      expectCode(
        () =>
          runAfterDurableAttempting(
            {
              root: fx.root,
              recoveryDir: fx.recovery,
              changeId: 'chg_fail',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              failedCalls += 1;
            },
          ),
        'flush.failed',
      );
      assert.equal(failedCalls, 0);
      assert.equal(existsSync(join(fx.recovery, 'chg_fail.attempting')), false);
      assert.equal(readFileSync(join(fx.root, 'ordered.txt'), 'utf8'), before);

      let nativeCalls = 0;
      expectCode(
        () =>
          requireFsSafe().afterDurableAttempting(
            fx.recovery,
            'chg_native_fail',
            Buffer.from('S'),
            Buffer.from('P'),
            Buffer.from('A'),
            () => {
              nativeCalls += 1;
            },
          ),
        'flush.failed',
      );
      assert.equal(nativeCalls, 0);
      assert.equal(existsSync(join(fx.recovery, 'chg_native_fail.attempting')), false);
      assert.equal(readFileSync(join(fx.root, 'ordered.txt'), 'utf8'), before);
    } finally {
      delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_DIRECTORY_FLUSH'];
    }
  } finally {
    fx.cleanup();
  }
});

test('a missing native module fails closed before any callback or file change', async () => {
  const fx = fixture();
  try {
    const isolated = join(fx.base, 'isolated');
    mkdirSync(isolated);
    copyFileSync(join(packageDir, 'index.js'), join(isolated, 'index.js'));
    const mod = await import(`${pathToFileURL(join(isolated, 'index.js')).href}?t=${Date.now()}`);
    assert.equal(mod.isAvailable(), false);
    expectCode(() => mod.probe(fx.root, fx.recovery), 'fs_safe.unavailable');
    let calls = 0;
    expectCode(
      () =>
        mod.runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_missing',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            calls += 1;
          },
        ),
      'fs_safe.unavailable',
    );
    assert.equal(calls, 0);
    assert.equal(existsSync(join(fx.recovery, 'chg_missing.snapshot')), false);
    assert.equal(existsSync(join(fx.root, 'changed.txt')), false);
  } finally {
    fx.cleanup();
  }
});
