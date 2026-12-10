/**
 * linux-platform.test.ts: the Linux platform services and the os-release parser.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { linuxPlatform, parseOsRelease } from '../src/main/platform/linux.js';

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');

describe('linuxPlatform', () => {
  it('is its own platform, with a polkit elevation model', () => {
    expect(linuxPlatform.id).toBe('linux');
    expect(linuxPlatform.elevation.kind).toBe('polkit');
  });

  it('wires the login shell, the launcher census and the shared diff', async () => {
    expect(typeof linuxPlatform.loginShellEnv).toBe('function');
    expect(await linuxPlatform.takeAppCensus()).toBeInstanceOf(Map);
    expect(linuxPlatform.diffBrokenApps(new Map(), new Map())).toEqual([]);
  });
});

describe('parseOsRelease', () => {
  it('names the distribution and the kernel from a captured Fedora os-release', () => {
    expect(parseOsRelease(fixture('os-release-fedora.txt'), '7.3.8-300.fc45.x86_64')).toBe(
      'Fedora Linux 45 (Forty Five), kernel 7.3.8-300.fc45.x86_64',
    );
  });

  it('names CachyOS from its captured os-release', () => {
    expect(parseOsRelease(fixture('os-release-cachyos.txt'), '6.18.2-2-cachyos')).toBe('CachyOS, kernel 6.18.2-2-cachyos');
  });

  it('falls back to a plain label when os-release says nothing useful', () => {
    expect(parseOsRelease('', '6.1.0')).toBe('Linux, kernel 6.1.0');
  });

  it('falls back to NAME and VERSION_ID when PRETTY_NAME is missing', () => {
    expect(parseOsRelease('NAME="Arch Linux"\nVERSION_ID=rolling\n', '6.12.1')).toBe(
      'Arch Linux rolling, kernel 6.12.1',
    );
  });
});
