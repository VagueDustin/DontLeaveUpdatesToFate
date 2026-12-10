/**
 * providers/index.ts: the registry.
 *
 * Order here is the order the sidebar and the table group by: system-wide managers first (they own
 * the most packages and most often need elevation), then language managers, then toolchains.
 */

import type { ProviderId } from '../../shared/types.js';
import { aurProvider } from './aur.js';
import { brewCaskProvider, brewFormulaProvider } from './brew.js';
import { chocolateyProvider } from './chocolatey.js';
import { dnfProvider } from './dnf.js';
import { flatpakProvider } from './flatpak.js';
import { fwupdProvider } from './fwupd.js';
import { masProvider } from './mas.js';
import { softwareUpdateProvider } from './softwareupdate.js';
import { npmProvider, pnpmProvider } from './node.js';
import { pacmanProvider } from './pacman.js';
import { pipProvider } from './pip.js';
import { cargoProvider, rustupProvider } from './rust.js';
import { scoopProvider } from './scoop.js';
import type { Provider } from './types.js';
import { uvPythonProvider, uvToolProvider } from './uv.js';
import { wingetProvider } from './winget.js';

const windowsProviders: Provider[] = [wingetProvider, chocolateyProvider, scoopProvider];
const macProviders: Provider[] = [
  brewFormulaProvider,
  brewCaskProvider,
  masProvider,
  softwareUpdateProvider,
  uvToolProvider,
  uvPythonProvider,
];
const linuxProviders: Provider[] = [dnfProvider, pacmanProvider, aurProvider, flatpakProvider, fwupdProvider, uvToolProvider, uvPythonProvider];
const sharedProviders: Provider[] = [npmProvider, pnpmProvider, pipProvider, cargoProvider, rustupProvider];

/** The providers for an OS, in sidebar order. */
export function providersFor(os: NodeJS.Platform): Provider[] {
  const own = os === 'darwin' ? macProviders : os === 'linux' ? linuxProviders : windowsProviders;
  return [...own, ...sharedProviders];
}

export const providers: Provider[] = providersFor(process.platform);

const byId = new Map<ProviderId, Provider>(providers.map((p) => [p.id, p]));

export function getProvider(id: ProviderId): Provider | undefined {
  return byId.get(id);
}

export type { Provider, ProviderRuntime, ProbeResult } from './types.js';
