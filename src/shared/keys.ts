/**
 * keys.ts: how a keyboard shortcut is written for the platform the app is running on.
 */

export type UiPlatform = 'windows' | 'mac' | 'linux';

/** `⌘F` on a Mac, `Ctrl+F` on Windows and Linux. */
export function shortcutLabel(key: string, platform: UiPlatform): string {
  return platform === 'mac' ? `⌘${key}` : `Ctrl+${key}`;
}

/** The system file manager, for "Show in …" labels. */
export function fileManagerName(platform: UiPlatform): 'Finder' | 'Explorer' | 'Files' {
  if (platform === 'linux') return 'Files';
  return platform === 'mac' ? 'Finder' : 'Explorer';
}
