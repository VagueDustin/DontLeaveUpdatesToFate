import { describe, expect, it } from 'vitest';

import { fileManagerName, shortcutLabel } from '../src/shared/keys.js';

describe('shortcutLabel', () => {
  it('uses the Command symbol on a Mac', () => {
    expect(shortcutLabel('F', 'mac')).toBe('⌘F');
  });

  it('uses Ctrl+ on Windows', () => {
    expect(shortcutLabel('F', 'windows')).toBe('Ctrl+F');
  });

  it('uses Ctrl+ on Linux', () => {
    expect(shortcutLabel('F', 'linux')).toBe('Ctrl+F');
  });
});

describe('fileManagerName', () => {
  it('names the file manager on each platform', () => {
    expect(fileManagerName('mac')).toBe('Finder');
    expect(fileManagerName('windows')).toBe('Explorer');
    expect(fileManagerName('linux')).toBe('Files');
  });
});
