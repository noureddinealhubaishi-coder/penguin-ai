/* global Buffer, process, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  acquireRecoveryGate,
  recoveryUsage,
  runAfterDurableAttempting,
  writeRecoveryFile,
} from '../index.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const indexUrl = pathToFileURL(join(packageDir, 'index.js')).href;
const childImports = `import { acquireRecoveryGate, writeRecoveryFile, runAfterDurableAttempting } from ${JSON.stringify(indexUrl)};
import * as fs from 'node:fs';
import { join as joinPath } from 'node:path';
function errCode(error) {
  if (error && error.code && error.code !== 'GenericFailure') return error.code;
  return String(error && error.message).split(':')[0];
}
`;

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-fs-safe-b-')));
  const root = join(base, 'workspace');
  const recovery = join(base, 'recovery');
  mkdirSync(root);
  return {
    base,
    root,
    recovery,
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

function lastJson(text) {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(lines.length > 0, `expected JSON output, got: ${text}`);
  return JSON.parse(lines[lines.length - 1]);
}

function startChild(source, { env = {} } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const lines = [];
  const all = [];
  const pending = [];
  let buffer = '';
  let stderr = '';
  let exitInfo = null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      all.push(line);
      const at = pending.findIndex((entry) => line.startsWith(entry.prefix));
      if (at >= 0) {
        const entry = pending.splice(at, 1)[0];
        clearTimeout(entry.timer);
        entry.resolve(line);
      } else {
        lines.push(line);
      }
    }
  });
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal };
    for (const entry of pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`child exited code=${code} signal=${signal}: ${stderr}`));
    }
  });
  const waitForLine = (prefix, timeoutMs = 20000) => {
    const at = lines.findIndex((line) => line.startsWith(prefix));
    if (at >= 0) {
      return Promise.resolve(lines.splice(at, 1)[0]);
    }
    if (exitInfo) {
      return Promise.reject(new Error(`child exited before ${prefix}: ${stderr}`));
    }
    return new Promise((resolveLine, rejectLine) => {
      const entry = { prefix, resolve: resolveLine, reject: rejectLine, timer: null };
      entry.timer = setTimeout(() => {
        const index = pending.indexOf(entry);
        if (index >= 0) {
          pending.splice(index, 1);
        }
        rejectLine(new Error(`timeout waiting for ${prefix}: ${stderr}`));
      }, timeoutMs);
      pending.push(entry);
    });
  };
  const waitExit = () =>
    exitInfo
      ? Promise.resolve(exitInfo)
      : new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  return {
    child,
    all,
    waitForLine,
    waitExit,
    getStderr: () => stderr,
  };
}

async function runChild(source, options) {
  const spawned = startChild(source, options);
  const exit = await spawned.waitExit();
  return {
    code: exit.code,
    signal: exit.signal,
    stdout: spawned.all.join('\n'),
    stderr: spawned.getStderr(),
  };
}

const workerSource = `
  const { parentPort, workerData } = require('node:worker_threads');
  import(workerData.indexUrl).then((api) => {
    if (workerData.role === 'holder') {
      try {
        const gate = api.acquireRecoveryGate(workerData.recovery);
        parentPort.postMessage({ ready: true });
        parentPort.on('message', (message) => {
          if (message === 'release') {
            gate.release();
            parentPort.postMessage({ released: true });
          }
        });
      } catch (error) {
        parentPort.postMessage({ error: String(error.message).split(':')[0] });
      }
      return;
    }
    try {
      api.acquireRecoveryGate(workerData.recovery);
      parentPort.postMessage({ code: 'OK' });
    } catch (error) {
      parentPort.postMessage({ code: String(error.message).split(':')[0] });
    }
  });
`;

function nextMessage(worker) {
  return new Promise((resolveMessage, rejectMessage) => {
    worker.once('message', resolveMessage);
    worker.once('error', rejectMessage);
  });
}

function actualRecoveryFiles(recovery) {
  const files = readdirSync(recovery).filter((name) => statSync(join(recovery, name)).isFile());
  const bytes = files.reduce((sum, name) => sum + statSync(join(recovery, name)).size, 0);
  return { files, bytes };
}

test('L1: a second process gets lock.busy while the first holds the gate', async () => {
  const fx = fixture();
  const holder = startChild(`
    ${childImports}
    const gate = acquireRecoveryGate(${JSON.stringify(fx.recovery)});
    process.stdout.write('READY\\n');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (data) => {
      if (data.includes('RELEASE')) {
        gate.release();
        process.stdout.write('RELEASED\\n');
        process.exit(0);
      }
    });
    setInterval(() => {}, 1000);
  `);
  try {
    await holder.waitForLine('READY');
    const workspaceBefore = readdirSync(fx.root);
    const recoveryBefore = readdirSync(fx.recovery).sort();

    const busyResult = await runChild(`
      ${childImports}
      const started = Date.now();
      let code = 'OK';
      try {
        const gate = acquireRecoveryGate(${JSON.stringify(fx.recovery)});
        gate.release();
      } catch (error) {
        code = errCode(error);
      }
      process.stdout.write(JSON.stringify({ code, ms: Date.now() - started }) + '\\n');
    `);
    assert.equal(busyResult.code, 0, busyResult.stderr);
    const busy = lastJson(busyResult.stdout);
    assert.equal(busy.code, 'lock.busy');
    assert.ok(busy.ms < 1000, `lock.busy took ${busy.ms}ms`);

    let callbackCalls = 0;
    const busyError = expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_l1',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            callbackCalls += 1;
          },
        ),
      'lock.busy',
    );
    assert.equal(busyError.code, 'lock.busy');
    assert.equal(callbackCalls, 0);
    expectCode(() => writeRecoveryFile(fx.recovery, 'chg_l1.write', 'X'), 'lock.busy');
    assert.deepEqual(readdirSync(fx.root), workspaceBefore);
    assert.deepEqual(readdirSync(fx.recovery).sort(), recoveryBefore);
    assert.equal(existsSync(join(fx.recovery, 'chg_l1.write')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_l1.snapshot')), false);

    holder.child.stdin.write('RELEASE\n');
    await holder.waitForLine('RELEASED');
    await holder.waitExit();
  } finally {
    holder.child.kill('SIGKILL');
    fx.cleanup();
  }
});

test('L2: after process A releases the gate, process B succeeds and recovery usage matches the real files', async () => {
  const fx = fixture();
  try {
    const first = await runChild(`
      ${childImports}
      // This process creates the recovery directory, acquires the gate, then releases it.
      const gate = acquireRecoveryGate(${JSON.stringify(fx.recovery)});
      gate.release();
      process.stdout.write('RELEASED\\n');
    `);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.includes('RELEASED'), true);

    const afterResult = await runChild(`
      ${childImports}
      const started = Date.now();
      let code = 'OK';
      try {
        const gate = acquireRecoveryGate(${JSON.stringify(fx.recovery)});
        const written = writeRecoveryFile(${JSON.stringify(fx.recovery)}, 'chg_l2.done', Buffer.from('L2'));
        gate.release();
        code = written.size === 2 ? 'OK' : 'BAD_SIZE';
      } catch (error) {
        code = errCode(error);
      }
      process.stdout.write(JSON.stringify({ code, ms: Date.now() - started }) + '\\n');
    `);
    assert.equal(afterResult.code, 0, afterResult.stderr);
    const after = lastJson(afterResult.stdout);
    assert.equal(after.code, 'OK');
    assert.ok(after.ms < 1000, `acquire after release took ${after.ms}ms`);

    const usage = recoveryUsage(fx.recovery);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.equal(actual.files.includes('chg_l2.done'), true);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.bytes, actual.bytes);
  } finally {
    fx.cleanup();
  }
});

test('L3: a failed write in process A releases the gate and process B succeeds', async () => {
  const fx = fixture();
  try {
    const a = await runChild(
      `
        ${childImports}
        let code = 'OK';
        try {
          writeRecoveryFile(${JSON.stringify(fx.recovery)}, 'chg_l3.prepared', Buffer.from('P'));
        } catch (error) {
          code = errCode(error);
        }
        process.stdout.write(JSON.stringify({ code }) + '\\n');
      `,
      { env: { PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE: 'chg_l3.prepared' } },
    );
    assert.equal(a.code, 0, a.stderr);
    const aResult = lastJson(a.stdout);
    assert.equal(aResult.code, 'recovery.write_failed');
    assert.equal(existsSync(join(fx.recovery, 'chg_l3.prepared')), false);

    const b = await runChild(`
      ${childImports}
      let code = 'OK';
      try {
        writeRecoveryFile(${JSON.stringify(fx.recovery)}, 'chg_l3.after', Buffer.from('B'));
      } catch (error) {
        code = errCode(error);
      }
      process.stdout.write(JSON.stringify({ code }) + '\\n');
    `);
    assert.equal(b.code, 0, b.stderr);
    const bResult = lastJson(b.stdout);
    assert.equal(bResult.code, 'OK');
    assert.equal(existsSync(join(fx.recovery, 'chg_l3.after')), true);
  } finally {
    fx.cleanup();
  }
});

test('L4: a killed process releases the OS lock so the next process succeeds within one second', async () => {
  const fx = fixture();
  const holder = startChild(`
    ${childImports}
    acquireRecoveryGate(${JSON.stringify(fx.recovery)});
    process.stdout.write('READY\\n');
    setInterval(() => {}, 1000);
  `);
  try {
    await holder.waitForLine('READY');
    holder.child.kill('SIGKILL');
    await holder.waitExit();

    const next = await runChild(`
      ${childImports}
      const started = Date.now();
      let code = 'OK';
      try {
        const gate = acquireRecoveryGate(${JSON.stringify(fx.recovery)});
        gate.release();
      } catch (error) {
        code = errCode(error);
      }
      process.stdout.write(JSON.stringify({ code, ms: Date.now() - started }) + '\\n');
    `);
    assert.equal(next.code, 0, next.stderr);
    const result = lastJson(next.stdout);
    assert.equal(result.code, 'OK');
    assert.ok(result.ms < 1000, `acquire after kill took ${result.ms}ms`);
  } finally {
    fx.cleanup();
  }
});

test('L5: acquireRecoveryGate then afterDurableAttempting on the same thread is reentrant', () => {
  const fx = fixture();
  try {
    const gate = acquireRecoveryGate(fx.recovery);
    try {
      let called = 0;
      runAfterDurableAttempting(
        {
          root: fx.root,
          recoveryDir: fx.recovery,
          changeId: 'chg_l5',
          snapshot: 'S',
          prepared: 'P',
          attempting: 'A',
        },
        () => {
          called += 1;
        },
      );
      assert.equal(called, 1);
      for (const stage of ['snapshot', 'prepared', 'attempting']) {
        assert.equal(existsSync(join(fx.recovery, `chg_l5.${stage}`)), true);
      }
    } finally {
      gate.release();
    }
    const again = acquireRecoveryGate(fx.recovery);
    again.release();
    writeRecoveryFile(fx.recovery, 'chg_l5.write', 'W');
    assert.equal(existsSync(join(fx.recovery, 'chg_l5.write')), true);
  } finally {
    fx.cleanup();
  }
});

test('L6: two worker threads in one process exclude each other with lock.busy', async () => {
  const fx = fixture();
  let holder;
  let contender;
  try {
    holder = new Worker(workerSource, {
      eval: true,
      workerData: { indexUrl, recovery: fx.recovery, role: 'holder' },
    });
    const ready = await nextMessage(holder);
    assert.deepEqual(ready, { ready: true });

    contender = new Worker(workerSource, {
      eval: true,
      workerData: { indexUrl, recovery: fx.recovery, role: 'blocked' },
    });
    const blocked = await nextMessage(contender);
    assert.equal(blocked.code, 'lock.busy');

    const releasedPromise = nextMessage(holder);
    holder.postMessage('release');
    const released = await releasedPromise;
    assert.deepEqual(released, { released: true });
  } finally {
    if (holder) {
      await holder.terminate();
    }
    if (contender) {
      await contender.terminate();
    }
    fx.cleanup();
  }
});

test('L7: an alternate path to the same lock file resolves to the same gate key', async () => {
  const fx = fixture();
  const linkRoot = mkdtempSync(join(tmpdir(), 'penguin-fs-safe-link-'));
  let holder;
  try {
    mkdirSync(fx.recovery);
    let aliasBase;
    if (isWindows) {
      aliasBase = join(linkRoot, 'junction-base');
      execFileSync('cmd', ['/c', 'mklink', '/J', aliasBase, fx.base], { stdio: 'ignore' });
    } else {
      aliasBase = join(linkRoot, 'alias');
      symlinkSync(fx.base, aliasBase, 'dir');
      expectCode(
        () => acquireRecoveryGate(`${fx.base}/workspace/../recovery`),
        'recovery.invalid_dir',
      );
    }
    const alternate = join(aliasBase, 'recovery');
    const gate = acquireRecoveryGate(fx.recovery);
    try {
      holder = new Worker(workerSource, {
        eval: true,
        workerData: { indexUrl, recovery: alternate, role: 'blocked' },
      });
      const result = await nextMessage(holder);
      assert.equal(result.code, 'lock.busy');
      assert.equal(existsSync(join(fx.recovery, 'chg_l7.tmp')), false);
    } finally {
      gate.release();
    }
  } finally {
    if (holder) {
      await holder.terminate();
    }
    rmSync(linkRoot, { recursive: true, force: true });
    fx.cleanup();
  }
});

test('L8: a process inside the afterDurableAttempting callback blocks other writers with lock.busy', async () => {
  const fx = fixture();
  const paused = startChild(`
    ${childImports}
    runAfterDurableAttempting(
      {
        root: ${JSON.stringify(fx.root)},
        recoveryDir: ${JSON.stringify(fx.recovery)},
        changeId: 'chg_l8',
        snapshot: 'S',
        prepared: 'P',
        attempting: 'A',
      },
      () => {
        fs.writeSync(1, 'IN_CALLBACK\\n');
        fs.readFileSync(0, 'utf8');
        fs.writeSync(1, 'CALLBACK_DONE\\n');
      },
    );
    fs.writeSync(1, 'FINISHED\\n');
    process.exit(0);
  `);
  try {
    await paused.waitForLine('IN_CALLBACK');
    assert.equal(existsSync(join(fx.recovery, 'chg_l8.snapshot')), true);
    assert.equal(existsSync(join(fx.recovery, 'chg_l8.prepared')), true);
    assert.equal(existsSync(join(fx.recovery, 'chg_l8.attempting')), true);

    const workspaceBefore = readdirSync(fx.root);
    const recoveryBefore = readdirSync(fx.recovery).sort();
    expectCode(() => writeRecoveryFile(fx.recovery, 'chg_l8.blocked', 'X'), 'lock.busy');
    let callbackCalls = 0;
    expectCode(
      () =>
        runAfterDurableAttempting(
          {
            root: fx.root,
            recoveryDir: fx.recovery,
            changeId: 'chg_l8_b',
            snapshot: 'S',
            prepared: 'P',
            attempting: 'A',
          },
          () => {
            callbackCalls += 1;
          },
        ),
      'lock.busy',
    );
    assert.equal(callbackCalls, 0);
    assert.deepEqual(readdirSync(fx.root), workspaceBefore);
    assert.deepEqual(readdirSync(fx.recovery).sort(), recoveryBefore);
    assert.equal(existsSync(join(fx.recovery, 'chg_l8.blocked')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_l8_b.snapshot')), false);

    paused.child.stdin.end('GO');
    await paused.waitForLine('FINISHED');
    await paused.waitExit();

    writeRecoveryFile(fx.recovery, 'chg_l8.after', 'Y');
    const usage = recoveryUsage(fx.recovery);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.bytes, actual.bytes);
  } finally {
    paused.child.kill('SIGKILL');
    fx.cleanup();
  }
});

test('L9: a failed lock release poisons the key and later attempts return lock.failed without writing', async () => {
  const fx = fixture();
  try {
    const result = await runChild(
      `
        ${childImports}
        const recovery = ${JSON.stringify(fx.recovery)};
        const first = writeRecoveryFile(recovery, 'chg_l9.first', Buffer.from('ONE'));
        let secondCode = 'OK';
        try {
          writeRecoveryFile(recovery, 'chg_l9.second', Buffer.from('TWO'));
        } catch (error) {
          secondCode = errCode(error);
        }
        let gateCode = 'OK';
        try {
          const gate = acquireRecoveryGate(recovery);
          gate.release();
        } catch (error) {
          gateCode = errCode(error);
        }
        let callbackCalls = 0;
        let afterCode = 'OK';
        try {
          runAfterDurableAttempting(
            {
              root: ${JSON.stringify(fx.root)},
              recoveryDir: recovery,
              changeId: 'chg_l9_run',
              snapshot: 'S',
              prepared: 'P',
              attempting: 'A',
            },
            () => {
              callbackCalls += 1;
            },
          );
        } catch (error) {
          afterCode = errCode(error);
        }
        process.stdout.write(JSON.stringify({
          firstSize: first.size,
          secondCode,
          gateCode,
          afterCode,
          callbackCalls,
          firstExists: fs.existsSync(joinPath(recovery, 'chg_l9.first')),
          secondExists: fs.existsSync(joinPath(recovery, 'chg_l9.second')),
          runExists: fs.existsSync(joinPath(recovery, 'chg_l9_run.snapshot')),
        }) + '\\n');
      `,
      { env: { PENGUIN_FS_SAFE_TEST_FAIL_LOCK_RELEASE: '1' } },
    );
    assert.equal(result.code, 0, result.stderr);
    const outcome = lastJson(result.stdout);
    assert.equal(outcome.firstSize, 3);
    assert.equal(outcome.firstExists, true);
    assert.equal(outcome.secondCode, 'lock.failed');
    assert.equal(outcome.secondExists, false);
    assert.equal(outcome.gateCode, 'lock.failed');
    assert.equal(outcome.afterCode, 'lock.failed');
    assert.equal(outcome.callbackCalls, 0);
    assert.equal(outcome.runExists, false);
  } finally {
    fx.cleanup();
  }
});

test('L10: releasing a RecoveryGate twice is safe and leaves the gate usable', () => {
  const fx = fixture();
  try {
    const gate = acquireRecoveryGate(fx.recovery);
    gate.release();
    gate.release();
    writeRecoveryFile(fx.recovery, 'chg_l10.first', 'A');
    const second = acquireRecoveryGate(fx.recovery);
    second.release();
    second.release();
    writeRecoveryFile(fx.recovery, 'chg_l10.second', 'B');
    assert.equal(existsSync(join(fx.recovery, 'chg_l10.second')), true);
  } finally {
    fx.cleanup();
  }
});
