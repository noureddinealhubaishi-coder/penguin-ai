/* global process */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = resolve(packageDir, process.env['CARGO_TARGET_DIR'] ?? 'target');
const releaseDir = join(targetDir, 'release');

const cargoArgs = ['build', '--release'];
if (process.env['FS_SAFE_TEST_HOOKS'] === '1') {
  cargoArgs.push('--features', 'test-hooks');
}
execFileSync('cargo', cargoArgs, {
  cwd: packageDir,
  stdio: 'inherit',
});

const libraryName =
  process.platform === 'win32'
    ? 'fs_safe.dll'
    : process.platform === 'darwin'
      ? 'libfs_safe.dylib'
      : 'libfs_safe.so';
const built = join(releaseDir, libraryName);
if (!existsSync(built)) {
  throw new Error(`Native library was not produced at ${built}`);
}
const destination = join(packageDir, 'fs_safe.node');
copyFileSync(built, destination);
process.stdout.write(`Built ${destination}\n`);
