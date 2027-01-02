/* global process, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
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

const CAP = 64 * 1024 * 1024;
const TEN_MIB = 10 * 1024 * 1024;

function makeFiller(recovery, name, size) {
  mkdirSync(recovery, { recursive: true });
  const fd = openSync(join(recovery, name), 'w');
  try {
    ftruncateSync(fd, size);
  } finally {
    closeSync(fd);
  }
}

async function waitForPath(path, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${path}`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

function contenderSource(fx, writeName, changeId) {
  return `
    ${childImports}
    const recovery = ${JSON.stringify(fx.recovery)};
    let writeCode = 'OK';
    try {
      writeRecoveryFile(recovery, ${JSON.stringify(writeName)}, 'B');
    } catch (error) {
      writeCode = errCode(error);
    }
    let callbackCalls = 0;
    let afterCode = 'OK';
    try {
      runAfterDurableAttempting(
        {
          root: ${JSON.stringify(fx.root)},
          recoveryDir: recovery,
          changeId: ${JSON.stringify(changeId)},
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
    process.stdout.write(JSON.stringify({ writeCode, afterCode, callbackCalls }) + '\\n');
  `;
}

function pausedWriterSource(fx, name, payload) {
  return `
    ${childImports}
    let code = 'OK';
    let size = 0;
    try {
      const info = writeRecoveryFile(${JSON.stringify(fx.recovery)}, ${JSON.stringify(name)}, ${JSON.stringify(payload)});
      size = info.size;
    } catch (error) {
      code = errCode(error);
    }
    process.stdout.write(JSON.stringify({ code, size }) + '\\n');
  `;
}

function concurrentWriterSource(fx, name, payloadExpr, retry) {
  return `
    ${childImports}
    const name = ${JSON.stringify(name)};
    const recovery = ${JSON.stringify(fx.recovery)};
    const payload = ${payloadExpr};
    const deadline = Date.now() + 30000;
    let code = 'OK';
    let size = 0;
    for (;;) {
      try {
        const info = writeRecoveryFile(recovery, name, payload);
        size = info.size;
        code = 'OK';
        break;
      } catch (error) {
        code = errCode(error);
        if (${retry} && code === 'lock.busy' && Date.now() < deadline) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
          continue;
        }
        break;
      }
    }
    process.stdout.write(JSON.stringify({ name, code, size }) + '\\n');
  `;
}

test('C1: exactly 64 MiB is allowed, one more byte gets recovery.cap_exceeded and no file is deleted', () => {
  const fx = fixture();
  try {
    makeFiller(fx.recovery, 'filler.bin', CAP - 16);
    const fitted = writeRecoveryFile(fx.recovery, 'c1_fit.bin', 'x'.repeat(16));
    assert.equal(fitted.size, 16);
    let usage = recoveryUsage(fx.recovery);
    let actual = actualRecoveryFiles(fx.recovery);
    assert.equal(usage.bytes, CAP);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.bytes, actual.bytes);
    assert.equal(actual.files.includes('.recovery.lock'), true);

    expectCode(() => writeRecoveryFile(fx.recovery, 'c1_over.bin', 'y'), 'recovery.cap_exceeded');
    assert.equal(existsSync(join(fx.recovery, 'c1_over.bin')), false);
    assert.equal(statSync(join(fx.recovery, 'filler.bin')).size, CAP - 16);
    assert.equal(statSync(join(fx.recovery, 'c1_fit.bin')).size, 16);
    usage = recoveryUsage(fx.recovery);
    actual = actualRecoveryFiles(fx.recovery);
    assert.equal(usage.bytes, CAP);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.bytes, actual.bytes);
  } finally {
    fx.cleanup();
  }
  const fx2 = fixture();
  try {
    expectCode(
      () => writeRecoveryFile(fx2.recovery, 'c1_huge.bin', 'z'.repeat(CAP + 1)),
      'recovery.cap_exceeded',
    );
    assert.equal(existsSync(join(fx2.recovery, 'c1_huge.bin')), false);
    const usage2 = recoveryUsage(fx2.recovery);
    const actual2 = actualRecoveryFiles(fx2.recovery);
    assert.equal(usage2.bytes, actual2.bytes);
    assert.equal(usage2.files, actual2.files.length);
  } finally {
    fx2.cleanup();
  }
});

test('C2: the scan fails closed when the recovery directory contains a non-regular entry', () => {
  const fx = fixture();
  try {
    mkdirSync(fx.recovery, { recursive: true });
    writeFileSync(join(fx.recovery, 'existing.bin'), 'KEEP');
    mkdirSync(join(fx.recovery, 'subdir'));
    expectCode(() => recoveryUsage(fx.recovery), 'recovery.scan_failed');
    expectCode(() => writeRecoveryFile(fx.recovery, 'c2_new.bin', 'N'), 'recovery.scan_failed');
    assert.equal(existsSync(join(fx.recovery, 'c2_new.bin')), false);
    assert.equal(statSync(join(fx.recovery, 'existing.bin')).size, 4);
    if (!isWindows) {
      rmSync(join(fx.recovery, 'subdir'), { recursive: true, force: true });
      symlinkSync(join(fx.recovery, 'existing.bin'), join(fx.recovery, 'link.bin'));
      expectCode(() => recoveryUsage(fx.recovery), 'recovery.scan_failed');
      expectCode(
        () => writeRecoveryFile(fx.recovery, 'c2_symlink.bin', 'N'),
        'recovery.scan_failed',
      );
      assert.equal(existsSync(join(fx.recovery, 'c2_symlink.bin')), false);
      assert.equal(statSync(join(fx.recovery, 'existing.bin')).size, 4);
    }
  } finally {
    fx.cleanup();
  }
});

test('C3: recovery usage counts every regular file including partial residue and the lock', () => {
  const fx = fixture();
  try {
    mkdirSync(fx.recovery, { recursive: true });
    writeFileSync(join(fx.recovery, 'chg_partial.snapshot'), 'PARTIAL');
    const written = writeRecoveryFile(fx.recovery, 'chg_c3.attempting', 'ATTEMPT');
    assert.equal(written.size, 7);
    const usage = recoveryUsage(fx.recovery);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.deepEqual(actual.files.sort(), [
      '.recovery.lock',
      'chg_c3.attempting',
      'chg_partial.snapshot',
    ]);
    assert.equal(usage.files, 3);
    assert.equal(usage.bytes, 14);
    assert.equal(usage.bytes, actual.bytes);
    assert.equal(usage.files, actual.files.length);
  } finally {
    fx.cleanup();
  }
});

test('C4: 8 processes of 10 MiB give 6 successes and 2 failures and keep usage at or below 64 MiB', async () => {
  const fx = fixture();
  try {
    const runs = [];
    for (let index = 0; index < 8; index += 1) {
      const name = `c4_${index}.bin`;
      runs.push({
        name,
        child: startChild(
          concurrentWriterSource(fx, name, `'d'.repeat(${TEN_MIB})`, true),
        ),
      });
    }
    const results = [];
    for (const run of runs) {
      const exit = await run.child.waitExit();
      assert.equal(exit.code, 0, run.child.getStderr());
      const result = lastJson(run.child.all.join('\n'));
      assert.equal(result.name, run.name);
      results.push(result);
    }
    const successes = results.filter((result) => result.code === 'OK');
    const failures = results.filter((result) => result.code !== 'OK');
    assert.equal(successes.length, 6);
    assert.equal(failures.length, 2);
    for (const result of successes) {
      assert.equal(result.size, TEN_MIB);
      assert.equal(existsSync(join(fx.recovery, result.name)), true);
    }
    for (const result of failures) {
      assert.ok(
        result.code === 'recovery.cap_exceeded' || result.code === 'lock.busy',
        `unexpected failure code ${result.code}`,
      );
      assert.equal(existsSync(join(fx.recovery, result.name)), false);
    }
    const usage = recoveryUsage(fx.recovery);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.ok(usage.bytes <= CAP, `usage ${usage.bytes} is above the cap`);
    assert.equal(usage.bytes, 6 * TEN_MIB);
    assert.equal(usage.bytes, actual.bytes);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.files, 7);
    for (const result of failures) {
      assert.equal(actual.files.includes(result.name), false);
    }
  } finally {
    fx.cleanup();
  }
});

test('C4b: one injected write failure under concurrent load leaves no residue and usage stays exact', async () => {
  const fx = fixture();
  try {
    const runs = [];
    for (let index = 0; index < 5; index += 1) {
      const name = `c4b_${index}.bin`;
      runs.push({
        name,
        child: startChild(
          concurrentWriterSource(fx, name, `'e'.repeat(${TEN_MIB})`, true),
        ),
      });
    }
    runs.push({
      name: 'c4b_bad.bin',
      child: startChild(
        concurrentWriterSource(fx, 'c4b_bad.bin', `'b'.repeat(1024)`, true),
        { env: { PENGUIN_FS_SAFE_TEST_FAIL_RECOVERY_WRITE: 'c4b_bad.bin' } },
      ),
    });
    const results = [];
    for (const run of runs) {
      const exit = await run.child.waitExit();
      assert.equal(exit.code, 0, run.child.getStderr());
      const result = lastJson(run.child.all.join('\n'));
      assert.equal(result.name, run.name);
      results.push(result);
    }
    const bad = results.find((result) => result.name === 'c4b_bad.bin');
    assert.equal(bad.code, 'recovery.write_failed');
    assert.equal(existsSync(join(fx.recovery, 'c4b_bad.bin')), false);
    const successes = results.filter(
      (result) => result.name !== 'c4b_bad.bin' && result.code === 'OK',
    );
    assert.equal(successes.length, 5);
    const usage = recoveryUsage(fx.recovery);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.equal(usage.bytes, 5 * TEN_MIB);
    assert.equal(usage.bytes, actual.bytes);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.files, 6);
    assert.equal(actual.files.includes('c4b_bad.bin'), false);
  } finally {
    fx.cleanup();
  }
});

test('C5: an attempt at the usage boundary during another write gets lock.busy, no file, no usage change and no callback', async () => {
  const fx = fixture();
  const marker = join(fx.base, 'pause');
  mkdirSync(marker);
  let pausedChild;
  try {
    const initial = acquireRecoveryGate(fx.recovery);
    initial.release();
    makeFiller(fx.recovery, 'filler.bin', CAP);
    const before = actualRecoveryFiles(fx.recovery);
    pausedChild = startChild(pausedWriterSource(fx, 'c5_a.bin', 'A'), {
      env: { PENGUIN_FS_SAFE_TEST_PAUSE_AFTER_RECOVERY_OPEN: marker },
    });
    await waitForPath(join(marker, 'paused'));

    const contender = await runChild(contenderSource(fx, 'c5_b.bin', 'chg_c5'));
    assert.equal(contender.code, 0, contender.stderr);
    const outcome = lastJson(contender.stdout);
    assert.equal(outcome.writeCode, 'lock.busy');
    assert.equal(outcome.afterCode, 'lock.busy');
    assert.equal(outcome.callbackCalls, 0);
    assert.equal(existsSync(join(fx.recovery, 'c5_b.bin')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_c5.snapshot')), false);
    const during = actualRecoveryFiles(fx.recovery);
    assert.deepEqual(during.files.sort(), before.files.sort());
    assert.equal(during.bytes, before.bytes);

    writeFileSync(join(marker, 'resume'), 'GO');
    const exit = await pausedChild.waitExit();
    assert.equal(exit.code, 0, pausedChild.getStderr());
    const writer = lastJson(pausedChild.all.join('\n'));
    assert.equal(writer.code, 'recovery.cap_exceeded');
    assert.equal(existsSync(join(fx.recovery, 'c5_a.bin')), false);
    const after = actualRecoveryFiles(fx.recovery);
    assert.deepEqual(after.files.sort(), before.files.sort());
    assert.equal(after.bytes, before.bytes);
    const usage = recoveryUsage(fx.recovery);
    assert.equal(usage.bytes, CAP);
    assert.equal(usage.bytes, after.bytes);
    assert.equal(usage.files, after.files.length);
  } finally {
    if (pausedChild) {
      pausedChild.child.kill('SIGKILL');
    }
    fx.cleanup();
  }
});

test('C6: the pause hook holds the gate after recovery open, contenders get lock.busy and the paused write then succeeds', async () => {
  const fx = fixture();
  const marker = join(fx.base, 'pause');
  mkdirSync(marker);
  let pausedChild;
  try {
    pausedChild = startChild(pausedWriterSource(fx, 'c6_a.bin', 'HELLO-PAUSED'), {
      env: { PENGUIN_FS_SAFE_TEST_PAUSE_AFTER_RECOVERY_OPEN: marker },
    });
    await waitForPath(join(marker, 'paused'));
    assert.equal(existsSync(join(fx.recovery, '.recovery.lock')), true);
    assert.equal(existsSync(join(fx.recovery, 'c6_a.bin')), false);

    const contender = await runChild(contenderSource(fx, 'c6_b.bin', 'chg_c6'));
    assert.equal(contender.code, 0, contender.stderr);
    const outcome = lastJson(contender.stdout);
    assert.equal(outcome.writeCode, 'lock.busy');
    assert.equal(outcome.afterCode, 'lock.busy');
    assert.equal(outcome.callbackCalls, 0);
    assert.equal(existsSync(join(fx.recovery, 'c6_b.bin')), false);
    assert.equal(existsSync(join(fx.recovery, 'chg_c6.snapshot')), false);
    const beforeResume = actualRecoveryFiles(fx.recovery);
    assert.deepEqual(beforeResume.files.sort(), ['.recovery.lock']);
    assert.equal(beforeResume.bytes, 0);

    writeFileSync(join(marker, 'resume'), 'GO');
    const exit = await pausedChild.waitExit();
    assert.equal(exit.code, 0, pausedChild.getStderr());
    const writer = lastJson(pausedChild.all.join('\n'));
    assert.equal(writer.code, 'OK');
    assert.equal(writer.size, 12);
    const actual = actualRecoveryFiles(fx.recovery);
    assert.deepEqual(actual.files.sort(), ['.recovery.lock', 'c6_a.bin']);
    assert.equal(actual.bytes, 12);
    const usage = recoveryUsage(fx.recovery);
    assert.equal(usage.files, actual.files.length);
    assert.equal(usage.bytes, actual.bytes);
    assert.equal(usage.bytes, 12);
  } finally {
    if (pausedChild) {
      pausedChild.child.kill('SIGKILL');
    }
    fx.cleanup();
  }
});
