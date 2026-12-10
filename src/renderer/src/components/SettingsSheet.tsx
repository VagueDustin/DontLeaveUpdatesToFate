/**
 * SettingsSheet.tsx: preferences, as a glass overlay.
 *
 * The largest glass surface in the app, and the one where it earns its keep most obviously: the
 * package table stays visible and refracted behind the sheet, so this reads as a layer over the work
 * rather than a separate screen.
 *
 * The surface itself belongs to the instrument layer, `.glass .glass--thick` from fate/glass.css
 * owns the tint, the refraction, the rim and the bevel, and fate/controls.css raises the tint here
 * specifically, because this sheet puts two hundred words of dense text over a populated table and
 * the default tint leaves them competing. Its own backdrop-filter was removed from app.css when this
 * changed: two on one element is two full readbacks per frame.
 */

import { useEffect, useRef, type JSX } from 'react';
import { LICENCE, LICENCE_URL, SOURCE_URL } from '@shared/brand';
import type { ProviderInfo, SigningKeyPolicy, UpdateChannel } from '@shared/types';
import { Icon } from './Icon.js';
import { useNumberField } from '../hooks/useNumberField.js';
import { useSpecular } from '../hooks/useSpecular.js';
import { useFocusTrap } from '../hooks/useFocusTrap.js';
import {
  appInfoStore,
  checkForUpdate,
  patchSettings,
  providersStore,
  refreshProviders,
  setShowSettings,
  settingsStore,
  updateStore,
  toggleProviderEnabled,
  uiPlatform,
  unskip,
  useStore,
} from '../state/index.js';

function Field({
  name,
  hint,
  children,
}: {
  name: string;
  hint: string;
  children: JSX.Element;
}): JSX.Element {
  return (
    <div className="field">
      <div className="field__text">
        <div className="field__name">{name}</div>
        <div className="field__hint">{hint}</div>
      </div>
      <div className="field__control">{children}</div>
    </div>
  );
}

function providerHint(info: ProviderInfo): string {
  if (info.unavailable === 'disabled') return 'Switched off, it will be skipped by scans.';
  if (!info.available) return info.unavailableDetail ?? 'Not available on this system.';
  return info.blurb;
}

/** The Linux signing-key policy, strict first because it is the default. */
const SIGNING_KEY_CHOICES: { value: SigningKeyPolicy; label: string }[] = [
  { value: 'refuse', label: 'Stop and tell me' },
  { value: 'accept', label: 'Accept and log' },
];

/** What this build can do about an update, in one clause. */
function describeChannel(channel: UpdateChannel): string {
  if (channel === 'installed') return 'Updates run the installer over this copy.';
  if (channel === 'portable') return 'Updates replace this portable file in place.';
  if (channel === 'store') return 'Updates are delivered by the Microsoft Store.';
  return 'Running unpackaged, so updates can be checked but not installed.';
}

export function SettingsSheet({ leaving = false }: { leaving?: boolean }): JSX.Element {
  const settings = useStore(settingsStore);
  const providers = useStore(providersStore);
  const info = useStore(appInfoStore);
  const os = uiPlatform(info);
  const verifyName = os === 'mac' ? 'Check apps after a run' : os === 'linux' ? 'Check app launchers after a run' : 'Check shortcuts after a run';
  const update = useStore(updateStore);
  const glass = useSpecular<HTMLDivElement>();
  const trapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(trapRef);
  const scanTimeout = useNumberField(settings.scanTimeoutSec, 15, 1800, (scanTimeoutSec) =>
    void patchSettings({ scanTimeoutSec }),
  );
  const updateTimeout = useNumberField(settings.updateTimeoutSec, 30, 7200, (updateTimeoutSec) =>
    void patchSettings({ updateTimeoutSec }),
  );

  // Escape closes the sheet: expected of anything that behaves like a dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setShowSettings(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const disabled = new Set(settings.disabledProviders);

  return (
    <div
      className="overlay"
      data-leaving={leaving ? 'true' : undefined}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) setShowSettings(false);
      }}
    >
      <div
        ref={(node) => {
          glass.current = node;
          trapRef.current = node;
        }}
        className="sheet glass glass--thick"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label="Settings"
      >
        <div className="sheet__head">
          <Icon name="settings" size={17} style={{ color: 'var(--accent-default)' }} />
          <span className="sheet__title">Settings</span>
          <div className="panel__grow" />
          <button
            type="button"
            className="btn btn--ghost btn--icon"
            onClick={() => setShowSettings(false)}
            aria-label="Close settings"
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="sheet__body">
          <div className="vd-section-label" style={{ paddingTop: 14 }}>
            Scanning
          </div>

          <Field
            name="Scan when the app opens"
            hint="Start a scan automatically instead of waiting for the button."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.scanOnLaunch}
              onChange={(event) => void patchSettings({ scanOnLaunch: event.target.checked })}
              aria-label="Scan when the app opens"
            />
          </Field>

          <Field
            name="Show packages with an unknown installed version"
            hint="Some managers cannot read the installed version. These upgrade less reliably, so they are hidden by default."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.includeUncertain}
              onChange={(event) => void patchSettings({ includeUncertain: event.target.checked })}
              aria-label="Show packages with an unknown installed version"
            />
          </Field>

          <Field name="Scan timeout" hint="Seconds before a single scan command is abandoned.">
            <span className="numfield">
              <input
                type="number"
                className="number"
                min={15}
                max={1800}
                step={15}
                {...scanTimeout}
                aria-label="Scan timeout in seconds"
              />
              <span className="numfield__unit" aria-hidden="true">
                sec
              </span>
            </span>
          </Field>

          <Field
            name="Update timeout"
            hint="Seconds before a single upgrade is abandoned. Large installers need a generous value."
          >
            <span className="numfield">
              <input
                type="number"
                className="number"
                min={30}
                max={7200}
                step={30}
                {...updateTimeout}
                aria-label="Update timeout in seconds"
              />
              <span className="numfield__unit" aria-hidden="true">
                sec
              </span>
            </span>
          </Field>

          <Field
            name={verifyName}
            hint={
              os === 'mac'
                ? 'Checks every app in Applications before and after, and names any the run left unable to launch. Only runs when the update includes an app.'
                : os === 'linux'
                  ? 'Compares the app launchers on this machine before and after, and names any the run left pointing at nothing. Only runs when the update includes a desktop app.'
                  : 'Compares Start Menu and Desktop shortcuts before and after, and names any the run left pointing at nothing. Only runs when the update includes a desktop installer.'
            }
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.verifyShortcuts}
              onChange={(event) => void patchSettings({ verifyShortcuts: event.target.checked })}
              aria-label={verifyName}
            />
          </Field>

          {os === 'mac' && (
            <Field
              name="Include apps that update themselves"
              hint="Homebrew hides apps like Chrome and Discord that keep themselves current. Turn this on to list them here too."
            >
              <input
                type="checkbox"
                className="toggle"
                checked={settings.includeSelfUpdatingApps}
                onChange={(event) => void patchSettings({ includeSelfUpdatingApps: event.target.checked })}
                aria-label="Include apps that update themselves"
              />
            </Field>
          )}

          {os === 'linux' && (
            <Field
              name="New signing keys"
              hint="A signing key proves who published a package. Accepting one means trusting that publisher from now on."
            >
              <div className="vd-segmented" role="radiogroup" aria-label="New signing keys">
                {SIGNING_KEY_CHOICES.map((choice) => (
                  <button
                    key={choice.value}
                    type="button"
                    className="vd-segment"
                    role="radio"
                    aria-checked={settings.signingKeys === choice.value}
                    onClick={() => void patchSettings({ signingKeys: choice.value })}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </Field>
          )}

          <div className="vd-section-label" style={{ paddingTop: 20 }}>
            Updates
          </div>

          <Field
            name="Check for a new version when the app opens"
            hint="One request to GitHub per launch. This is the only network call the app makes on its own; everything else is a package manager you asked to run."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.checkForUpdates}
              onChange={(event) => void patchSettings({ checkForUpdates: event.target.checked })}
              aria-label="Check for a new version when the app opens"
            />
          </Field>

          <Field
            name="This version"
            hint={
              // On the Store channel there is nothing to report and nothing to offer: Windows owns
              // the package, so the version is stated and the sentence names who is responsible.
              // Showing a check result here would imply this app could act on it.
              update.channel === 'store'
                ? `${update.current}. ${describeChannel(update.channel)}`
                : update.stage === 'checking'
                  ? 'Asking GitHub…'
                  : update.error
                    ? update.error
                    : update.release && update.stage !== 'current'
                      ? `${update.release.version} is available. ${describeChannel(update.channel)}`
                      : update.checkedAt
                        ? `${update.current} is the newest version, checked at ${new Date(update.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
                        : `${update.current}. ${describeChannel(update.channel)}`
            }
          >
            {update.channel === 'store' ? (
              <span className="about__dim">Managed by Windows</span>
            ) : (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={update.stage === 'checking' || update.stage === 'downloading'}
                onClick={() => void checkForUpdate()}
              >
                <Icon name="scan" size={13} />
                Check now
              </button>
            )}
          </Field>

          <div className="vd-section-label" style={{ paddingTop: 20 }}>
            Interface
          </div>

          <Field
            name="Follow the terminal"
            hint="Keep the readout pinned to the newest line while a run is in progress."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.followTerminal}
              onChange={(event) => void patchSettings({ followTerminal: event.target.checked })}
              aria-label="Follow the terminal"
            />
          </Field>

          <Field
            name="Respect the system reduced-motion setting"
            hint="Turn this off to keep animations even when your system asks apps to reduce motion."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.respectReducedMotion}
              onChange={(event) =>
                void patchSettings({ respectReducedMotion: event.target.checked })
              }
              aria-label="Respect the system reduced-motion setting"
            />
          </Field>

          <Field
            name="Refracting glass"
            hint="The title bar, this sheet and the floating menus bend what is behind them. Turn it off on a machine with weak graphics, the bevels, the gold edges and every animation still work without it."
          >
            <input
              type="checkbox"
              className="toggle"
              checked={settings.glassEffects}
              onChange={(event) => void patchSettings({ glassEffects: event.target.checked })}
              aria-label="Refracting glass"
            />
          </Field>

          <div className="vd-section-label" style={{ paddingTop: 20 }}>
            Skipped packages
          </div>

          {settings.skipped.length === 0 ? (
            <div className="field__hint" style={{ padding: '10px 0 4px' }}>
              Nothing skipped. Use the ⊘ button on any row to skip one version or stop offering a
              package altogether.
            </div>
          ) : (
            settings.skipped.map((rule) => (
              <div className="field" key={`${rule.key}@${rule.version ?? '*'}`}>
                <div className="field__text">
                  <div className="field__name">{rule.name}</div>
                  <div className="field__hint">
                    {rule.version === null
                      ? 'Never offered'
                      : `Version ${rule.version} declined, returns when something newer ships`}
                    {' · '}
                    <span style={{ fontFamily: 'var(--font-mono)' }}>{rule.key}</span>
                  </div>
                </div>
                <div className="field__control">
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => void unskip(rule)}
                    title="Offer this package again"
                  >
                    Un-skip
                  </button>
                </div>
              </div>
            ))
          )}

          <div
            className="vd-section-label"
            style={{ paddingTop: 20, display: 'flex', justifyContent: 'space-between' }}
          >
            <span>Package managers</span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void refreshProviders()}
              style={{ letterSpacing: 'normal', textTransform: 'none' }}
            >
              <Icon name="scan" size={13} />
              Re-detect
            </button>
          </div>

          {providers.map((info) => {
            // A manager whose binary was never found reads as OFF, not as an enabled switch that
            // happens to be greyed: showing scoop's toggle gold while the hint says "not on PATH" is
            // a contradiction the user has to resolve themselves.
            const installed = info.binary !== null;
            return (
              <Field key={info.id} name={`${info.label} (${info.command})`} hint={providerHint(info)}>
                <input
                  type="checkbox"
                  className="toggle"
                  checked={installed && !disabled.has(info.id)}
                  disabled={!installed}
                  onChange={() => void toggleProviderEnabled(info.id)}
                  aria-label={`Enable ${info.label}`}
                  title={installed ? undefined : `${info.command} is not installed on this system.`}
                />
              </Field>
            );
          })}

          <div className="vd-section-label" style={{ paddingTop: 20 }}>
            About
          </div>

          {/*
            The Appropriate Legal Notice the AGPL asks an interactive program to show: what this is,
            that it comes with no warranty, the terms, and where the source is. The footer already
            carries the copyright line, so it is not repeated here.
          */}
          <div className="about">
            <div className="about__line">
              {info ? `${info.productName} ${info.version}` : "Don't Leave Updates To Fate"}
              {info && (
                <span className="about__dim">
                  {' · '}
                  Electron {info.electron} · Chromium {info.chrome}
                </span>
              )}
            </div>
            <div className="about__line about__dim">
              Free software, with absolutely no warranty. You may redistribute and modify it under the
              terms of the{' '}
              <button
                type="button"
                className="link"
                onClick={() => void window.fate.openExternal(LICENCE_URL)}
              >
                {LICENCE}
              </button>
              .
            </div>
            <div className="about__line about__dim">
              Source:{' '}
              <button
                type="button"
                className="link"
                onClick={() => void window.fate.openExternal(SOURCE_URL)}
              >
                {SOURCE_URL.replace('https://', '')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
