/* global Buffer, process, console */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFile,
  probe,
  readFile,
  requireFsSafe,
  runAfterDurableAttempting,
} from '../index.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binaryPath = join(packageDir, 'fs_safe.node');

function run() {
  const binary = readFileSync(binaryPath);
  assert.equal(
    binary.includes(Buffer.from('testValidateWindowsLocalAbsDir')),
    false,
    'testValidateWindowsLocalAbsDir must not exist in the normal build',
  );
  assert.equal(
    binary.indexOf(Buffer.from('PENGUIN_FS_SAFE_TEST')),
    -1,
    'PENGUIN_FS_SAFE_TEST strings must not exist in the normal build',
  );
  assert.equal(
    typeof requireFsSafe().testValidateWindowsLocalAbsDir,
    'undefined',
    'test hook export must not be available in the normal build',
  );

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-fs-safe-normal-')));
  const root = join(base, 'workspace');
  const recovery = join(base, 'recovery');
  mkdirSync(root);
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'] = 'chk_normal.prepared';
  process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'] = '1';
  try {
    const created = createFile(root, 'normal.txt', 'ONE');
    assert.equal(readFile(root, 'normal.txt').content, 'ONE');
    assert.equal(created.hash.length, 64);

    const capability = probe(root, recovery);
    assert.equal(capability.flush, true);
    let called = 0;
    runAfterDurableAttempting(
      {
        root,
        recoveryDir: recovery,
        changeId: 'chk_normal',
        snapshot: 'S',
        prepared: 'P',
        attempting: 'A',
      },
      () => {
        called += 1;
      },
    );
    assert.equal(called, 1);
    assert.equal(existsSync(join(recovery, 'chk_normal.attempting')), true);
  } finally {
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE'];
    delete process.env['PENGUIN_FS_SAFE_TEST_FAIL_CLEANUP'];
    rmSync(base, { recursive: true, force: true });
  }
}

try {
  run();
  console.log('NORMAL BUILD CHECK PASS: test hooks are absent and the normal build behaves normally');
} catch (error) {
  console.error('NORMAL BUILD CHECK FAIL:', error?.stack ?? error);
  process.exitCode = 1;
}
