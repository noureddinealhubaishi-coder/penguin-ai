/* global Buffer */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let cachedNative;
let cachedFailure;

/** The native layer is missing or failed to load. Callers must fail closed. */
export class FsSafeUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FsSafeUnavailableError';
    this.code = 'fs_safe.unavailable';
  }
}

function requireNative() {
  if (cachedNative) {
    return cachedNative;
  }
  if (cachedFailure) {
    throw cachedFailure;
  }
  try {
    const native = require('./fs_safe.node');
    if (
      typeof native.probe !== 'function' ||
      typeof native.readFile !== 'function' ||
      typeof native.createFile !== 'function' ||
      typeof native.editFile !== 'function' ||
      typeof native.deleteFile !== 'function' ||
      typeof native.acquireRecoveryGate !== 'function' ||
      typeof native.claimRecovering !== 'function' ||
      typeof native.writeRecoveryFile !== 'function' ||
      typeof native.afterDurableAttempting !== 'function'
    ) {
      throw new Error('Native module is missing required exports');
    }
    cachedNative = native;
    return native;
  } catch {
    cachedFailure = new FsSafeUnavailableError(
      'The native safe-filesystem module is unavailable; the operation is refused',
    );
    throw cachedFailure;
  }
}

export function isAvailable() {
  try {
    requireNative();
    return true;
  } catch {
    return false;
  }
}

export function requireFsSafe() {
  return requireNative();
}

export function probe(root, recoveryDir) {
  return requireNative().probe(root, recoveryDir);
}

export function readFile(root, relativePath, maxBytes) {
  return requireNative().readFile(root, relativePath, maxBytes ?? null);
}

export function inspectFile(root, relativePath) {
  return requireNative().inspectFile(root, relativePath);
}

export function createFile(root, relativePath, content, mode) {
  return requireNative().createFile(root, relativePath, content, mode ?? null);
}

export function editFile(root, relativePath, content, expectedHash) {
  return requireNative().editFile(root, relativePath, content, expectedHash);
}

export function deleteFile(root, relativePath, expectedHash) {
  return requireNative().deleteFile(root, relativePath, expectedHash);
}

export function acquireRecoveryGate(recoveryDir) {
  return requireNative().acquireRecoveryGate(recoveryDir);
}

export function claimRecovering(recoveryDir, changeId) {
  return requireNative().claimRecovering(recoveryDir, changeId);
}

export function writeRecoveryFile(recoveryDir, name, data, mode) {
  return requireNative().writeRecoveryFile(
    recoveryDir,
    name,
    Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'),
    mode ?? null,
  );
}

export function recoveryUsage(recoveryDir) {
  return requireNative().recoveryUsage(recoveryDir);
}

export function recoveryCapBytes() {
  return requireNative().recoveryCapBytes();
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  return Buffer.from(String(value), 'utf8');
}

/**
 * Native errors carry their code inside the message (`code: detail`). Copy that code onto the
 * error object, and for a `recovery.partial` body expose the durable and failed stages.
 */
function decorateNativeError(error) {
  if (!error || typeof error !== 'object') {
    return error;
  }
  const message = String(error.message ?? '');
  const codeMatch = /^([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+):\s*([\s\S]*)$/.exec(message);
  let body = message;
  if (codeMatch) {
    error.code = codeMatch[1];
    body = codeMatch[2];
  }
  const partialMatch =
    /^recovery\.partial:\s+durable stages \[([^\]]*)\];\s+([a-z0-9_]+) failed with ([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+):/.exec(
      body,
    );
  if (partialMatch) {
    error.recoveryPartial = {
      durableStages: partialMatch[1]
        .split(',')
        .map((stage) => stage.trim())
        .filter(Boolean),
      failedStage: partialMatch[2],
      failedCode: partialMatch[3],
    };
  }
  return error;
}

/**
 * Verifies the native capability, writes snapshot -> prepared -> attempting durably, and only
 * then calls `writeCallback`. Any failure before the callback refuses the operation.
 */
export function runAfterDurableAttempting(options, writeCallback) {
  if (typeof writeCallback !== 'function') {
    throw new TypeError('writeCallback must be a function');
  }
  const native = requireNative();
  const capability = native.probe(options.root, options.recoveryDir);
  if (!capability || capability.flush !== true) {
    throw new FsSafeUnavailableError('Directory flush is not available; the write is refused');
  }
  try {
    native.afterDurableAttempting(
      options.recoveryDir,
      options.changeId,
      toBuffer(options.snapshot),
      toBuffer(options.prepared),
      toBuffer(options.attempting),
      () => {
        writeCallback(native);
      },
    );
  } catch (error) {
    throw decorateNativeError(error);
  }
}
