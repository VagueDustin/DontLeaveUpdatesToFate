/**
 * dossier-contents.test.tsx: a row that stands for many packages (pacman's Full system upgrade) lists
 * them in the detail pane.
 */

import './renderer-env.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { UpdateItem } from '../src/shared/types.js';
import { Dossier } from '../src/renderer/src/components/Dossier.js';
import type { Row, Workbench } from '../src/renderer/src/state/index.js';

const item = (patch: Partial<UpdateItem> = {}): UpdateItem => ({
  key: 'pacman:-:system-upgrade',
  provider: 'pacman',
  environment: null,
  id: 'system-upgrade',
  name: 'Full system upgrade',
  currentVersion: 'Installed',
  availableVersion: '2 packages',
  source: null,
  pinned: false,
  uncertain: false,
  local: false,
  location: null,
  ...patch,
});

function render(focused: UpdateItem): string {
  const row: Row = { item: focused, state: 'ready', note: null, source: 'pacman', kind: 'System', job: null } as Row;
  const wb = {
    phase: 'idle',
    focused: row,
    ui: { dossierTab: 'package', excluded: new Set<string>() },
    admin: () => false,
  } as unknown as Workbench;
  return renderToStaticMarkup(<Dossier wb={wb} />);
}

describe('Dossier package list', () => {
  it('lists each package with its version change', () => {
    const html = render(
      item({
        contents: [
          { name: 'linux-cachyos', current: '6.18.1-1', available: '6.18.2-2' },
          { name: 'xz', current: '5.8.5-1', available: '5.8.5-2' },
        ],
      }),
    );
    expect(html).toContain('Packages in this upgrade');
    expect(html).toMatch(/<ul class="contents">/);
    expect(html).toMatch(/linux-cachyos.*6\.18\.1-1.*6\.18\.2-2/);
    expect(html).toMatch(/xz.*5\.8\.5-1.*5\.8\.5-2/);
    expect(html.match(/<li/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('offers "Skip this upgrade" for a row identified by a skipToken, and the version otherwise', () => {
    expect(render(item({ skipToken: 'abcdef012345' }))).toContain('Skip this upgrade');
    expect(render(item({ skipToken: 'abcdef012345' }))).not.toContain('Skip 2 packages');
    const plain = render(item({ id: 'ripgrep', name: 'ripgrep', key: 'cargo:-:ripgrep', provider: 'cargo', availableVersion: '15.1.0' }));
    expect(plain).toContain('Skip 15.1.0');
    expect(plain).not.toContain('Skip this upgrade');
  });

  it('shows no list for an ordinary package', () => {
    const html = render(item({ id: 'ripgrep', name: 'ripgrep', key: 'cargo:-:ripgrep', provider: 'cargo' }));
    expect(html).not.toContain('Packages in this upgrade');
  });
});
