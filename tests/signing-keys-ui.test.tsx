/**
 * signing-keys-ui.test.tsx: the signing-key choice appears in Settings on Linux and nowhere else.
 */

import './renderer-env.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsSheet } from '../src/renderer/src/components/SettingsSheet.js';
import { appInfoStore, settingsStore } from '../src/renderer/src/state/app.js';

const saved = appInfoStore.get();
afterEach(() => appInfoStore.set(saved));

function render(platform: 'windows' | 'mac' | 'linux'): string {
  appInfoStore.set({ platform } as never);
  return renderToStaticMarkup(<SettingsSheet />);
}

describe('New signing keys setting', () => {
  it('renders on Linux with both choices and the description', () => {
    const html = render('linux');
    expect(html).toContain('New signing keys');
    expect(html).toContain('Stop and tell me');
    expect(html).toContain('Accept and log');
    expect(html).toContain(
      'A signing key proves who published a package. Accepting one means trusting that publisher from now on.',
    );
  });

  it('marks the stored choice', () => {
    const before = settingsStore.get();
    settingsStore.set({ ...before, signingKeys: 'refuse' });
    expect(render('linux')).toMatch(/aria-checked="true"[^>]*>Stop and tell me</);
    settingsStore.set({ ...before, signingKeys: 'accept' });
    expect(render('linux')).toMatch(/aria-checked="true"[^>]*>Accept and log</);
    settingsStore.set(before);
  });

  it('is absent on Windows and macOS', () => {
    for (const platform of ['windows', 'mac'] as const) {
      const html = render(platform);
      expect(html).not.toContain('New signing keys');
      expect(html).not.toContain('Accept and log');
    }
  });
});
