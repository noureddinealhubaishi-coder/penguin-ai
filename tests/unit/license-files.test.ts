import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));

const platformPackages = [
  'win32-x64-msvc',
  'win32-arm64-msvc',
  'win32-ia32-msvc',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64-gnu',
  'linux-x64-musl',
  'linux-arm64-gnu',
  'linux-arm64-musl',
  'linux-arm-gnueabihf',
  'linux-riscv64-gnu',
] as const;

describe('@napi-rs/keyring license files', () => {
  it('keeps the package LICENSE and every platform third-party notice in the repository', () => {
    const licenseDir = join(root, 'docs/licenses/napi-rs-keyring');
    const main = readFileSync(join(licenseDir, 'LICENSE'), 'utf8');

    expect(main).toContain('Copyright (c) 2020 N-API for Rust');
    expect(main).toContain('Permission is hereby granted, free of charge');

    for (const platform of platformPackages) {
      const file = join(licenseDir, platform, 'LICENSE.third-party.md');
      expect(existsSync(file), platform).toBe(true);
      const text = readFileSync(file, 'utf8');
      expect(text, platform).toContain('# Third-party licenses');
      expect(text.length, platform).toBeGreaterThan(1000);
    }

    const linux = readFileSync(join(licenseDir, 'linux-x64-gnu', 'LICENSE.third-party.md'), 'utf8');
    expect(linux).toContain('libdbus 1.14.4');
    expect(linux).toContain('AFL-2.1 OR GPL-2.0-or-later');
    expect(linux).toContain('GNU General Public License');

    const windows = readFileSync(
      join(licenseDir, 'win32-x64-msvc', 'LICENSE.third-party.md'),
      'utf8',
    );
    expect(windows).toContain('Unlicense OR MIT');
    expect(windows).toContain('| libloading | 0.9.0 | ISC |');
    expect(windows).toContain('Unicode-3.0');

    const macos = readFileSync(join(licenseDir, 'darwin-x64', 'LICENSE.third-party.md'), 'utf8');
    expect(macos).toContain('Unlicense OR MIT');
    expect(macos).toContain('| libloading | 0.9.0 | ISC |');
    expect(macos).toContain('Unicode-3.0');
  });

  it('has the main LICENSE and the installed platform notice in the installed package', () => {
    const pnpmDir = join(root, 'node_modules/.pnpm');
    const mainDir = join(pnpmDir, '@napi-rs+keyring@2.1.3/node_modules/@napi-rs/keyring');

    expect(existsSync(join(mainDir, 'LICENSE'))).toBe(true);
    const installedMain = JSON.parse(readFileSync(join(mainDir, 'package.json'), 'utf8')) as {
      version: string;
      license: string;
    };
    expect(installedMain.version).toBe('2.1.3');
    expect(installedMain.license).toBe('MIT');

    const installedPlatforms = readdirSync(pnpmDir).filter((name) =>
      /^@napi-rs\+keyring-(win32|linux|darwin)-.+@2\.1\.3$/.test(name),
    );
    expect(installedPlatforms.length).toBeGreaterThan(0);
    for (const entry of installedPlatforms) {
      const packageName = entry.slice(entry.indexOf('+') + 1, entry.lastIndexOf('@'));
      const platformDir = join(pnpmDir, entry, 'node_modules/@napi-rs', packageName);
      const notice = join(platformDir, 'LICENSE.third-party.md');
      expect(existsSync(notice), packageName).toBe(true);
      expect(readFileSync(notice, 'utf8').length, packageName).toBeGreaterThan(1000);
    }
  });

  it('pins the Windows x64 platform package in the lockfile', () => {
    const lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');

    expect(lockfile).toContain("'@napi-rs/keyring-win32-x64-msvc@2.1.3'");
    expect(lockfile).toContain("'@napi-rs/keyring@2.1.3'");
  });
});
