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

  it('has no login shell environment and an empty census until later tasks fill them in', async () => {
    expect(await linuxPlatform.loginShellEnv()).toBeNull();
    expect((await linuxPlatform.takeAppCensus()).size).toBe(0);
    expect(linuxPlatform.diffBrokenApps(new Map(), new Map())).toEqual([]);
  });
});

describe('parseOsRelease', () => {
  it('names the distribution and the kernel from a captured Fedora os-release', () => {
    expect(parseOsRelease(fixture('os-release-fedora.txt'), '7.3.8-300.fc45.x86_64')).toBe(
      'Fedora Linux 45 (Forty Five), kernel 7.3.8-300.fc45.x86_64',
    );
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
