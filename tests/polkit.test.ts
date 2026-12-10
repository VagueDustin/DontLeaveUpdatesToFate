/**
 * polkit.test.ts: wrapping a command for pkexec, reading its exit codes, and the Linux elevation model.
 * pkexec itself is never run.
 */

import { describe, expect, it } from 'vitest';

import { linuxPlatform } from '../src/main/platform/linux.js';
import { PKEXEC_DECLINED, PKEXEC_UNAVAILABLE, pkexecOutcome, wrapWithPkexec } from '../src/main/platform/polkit.js';

describe('wrapWithPkexec', () => {
  it('puts the absolute tool path first, after pkexec', () => {
    expect(wrapWithPkexec('/usr/bin/pkexec', '/usr/bin/dnf5', ['upgrade', 'vim'])).toEqual({
      file: '/usr/bin/pkexec',
      args: ['/usr/bin/dnf5', 'upgrade', 'vim'],
    });
  });

  it('refuses a tool that is not an absolute path, because pkexec clears the environment', () => {
    expect(() => wrapWithPkexec('/usr/bin/pkexec', 'dnf5', ['upgrade'])).toThrow();
  });
});

describe('pkexecOutcome', () => {
  it('maps 126 to declined and 127 to unavailable', () => {
    expect(pkexecOutcome(126)).toBe('declined');
    expect(pkexecOutcome(127)).toBe('unavailable');
  });

  it('says nothing for other codes', () => {
    expect(pkexecOutcome(0)).toBeNull();
    expect(pkexecOutcome(1)).toBeNull();
    expect(pkexecOutcome(null)).toBeNull();
  });

  it('has plain sentences for both outcomes', () => {
    expect(PKEXEC_DECLINED).toBe('Administrator password was not entered.');
    expect(PKEXEC_UNAVAILABLE).toBe(
      'No password dialog is available in this desktop session, so this needs a terminal.',
    );
  });
});

describe('linux polkit elevation', () => {
  const elevation = linuxPlatform.elevation;
  if (elevation.kind !== 'polkit') throw new Error('expected the polkit model');

  it('refuses to wrap until available() has been awaited', () => {
    expect(() => elevation.wrap('/usr/bin/dnf5', ['upgrade'])).toThrow(PKEXEC_UNAVAILABLE);
  });

  it('wraps with the resolved pkexec once available() succeeds, and throws when it does not', async () => {
    if (await elevation.available()) {
      const wrapped = elevation.wrap('/usr/bin/dnf5', ['upgrade']);
      expect(wrapped.file).toMatch(/pkexec$/);
      expect(wrapped.args).toEqual(['/usr/bin/dnf5', 'upgrade']);
    } else {
      expect(() => elevation.wrap('/usr/bin/dnf5', ['upgrade'])).toThrow(PKEXEC_UNAVAILABLE);
    }
  });

  it('counts prompts and declines', () => {
    const before = elevation.stats();
    elevation.recordPrompt(false);
    elevation.recordPrompt(true);
    expect(elevation.stats()).toEqual({ shown: before.shown + 2, declined: before.declined + 1 });
  });
});
