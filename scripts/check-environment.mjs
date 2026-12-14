#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const expectedNodeMajor = 22;
const minimumNodeMinor = 13;
const nodeVersion = process.versions.node;
const [nodeMajor, nodeMinor] = nodeVersion.split('.').map(Number);
const nodeSupported = nodeMajor === expectedNodeMajor && nodeMinor >= minimumNodeMinor;
let failed = false;

function line(label, value, ok) {
  const mark = ok === undefined ? '·' : ok ? 'OK' : 'FAIL';
  console.log(`${mark.padEnd(5)} ${label.padEnd(14)} ${value}`);
}

line('Node.js', nodeVersion, nodeSupported);
if (!nodeSupported) {
  console.error(
    `\nNode.js ${expectedNodeMajor}.${minimumNodeMinor}.0 or newer in the ${expectedNodeMajor}.x line is required (the store uses node:sqlite).`,
  );
  failed = true;
}

let pnpmVersion = 'not found';
try {
  pnpmVersion = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
} catch {
  // Reported below.
}
line('pnpm', pnpmVersion, pnpmVersion !== 'not found');
if (pnpmVersion === 'not found') {
  console.error('pnpm is required. Run: corepack enable');
  failed = true;
}

line('Platform', `${process.platform} ${process.arch}`);

if (failed) {
  process.exit(1);
}

console.log('\nEnvironment is ready for S2.');
