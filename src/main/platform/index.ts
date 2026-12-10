/**
 * platform/index.ts: the implementation for the OS this process runs on.
 */

import { linuxPlatform } from './linux.js';
import { macPlatform } from './mac.js';
import type { PlatformServices } from './types.js';
import { windowsPlatform } from './windows.js';

function select(os: NodeJS.Platform): PlatformServices {
  if (os === 'darwin') return macPlatform;
  if (os === 'linux') return linuxPlatform;
  return windowsPlatform;
}

export const platform: PlatformServices = select(process.platform);

export type { AppCensus, ElevationModel, PlatformId, PlatformServices } from './types.js';
