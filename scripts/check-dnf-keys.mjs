/**
 * check-dnf-keys.mjs: prove the dnf signing-key setting inside a disposable Fedora container.
 *
 * The strict default (spec 5.4a) has to hold for a key that only surfaces inside the transaction,
 * where `-y` would have accepted it. This builds a Fedora 45 container in which an upgrade needs a key
 * the system has not accepted (a few packages downgraded to the release repository, then the Fedora
 * key removed from the rpm keyring), and runs the provider's exact dnf command line, minus pkexec
 * because the container is already root, through the real `runCommand` with the real `dnfAnswer`:
 *
 *   refuse: no key imported, and the installed package set is unchanged.
 *   accept: the key is imported, and the packages are upgraded.
 *
 * Each mode starts from a fresh container off the same prepared image. Nothing runs on the host but
 * podman, rootless. Deliberately not part of `npm run verify`: it downloads packages. Run it with:
 *
 *   node scripts/check-dnf-keys.mjs [base-image]
 *
 * The base image defaults to registry.fedoraproject.org/fedora:45 (quay.io/fedora/fedora:45 is the
 * same image). Exits non-zero when either mode does not hold.
 */

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createServer } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_IMAGE = process.argv[2] ?? 'registry.fedoraproject.org/fedora:45';
const PREPARED = 'localhost/fate-dnf-keycheck:latest';
/** Packages with a newer build in `updates` than in the release repository `fedora`. */
const DOWNGRADE = ['curl', 'libcurl', 'libnghttp3', 'p11-kit', 'p11-kit-trust'];
const MINUTE = 60_000;

// The TypeScript sources import each other with .js specifiers; resolve them the way vitest does.
const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false },
  resolve: { alias: [{ find: /^(\.{1,2}\/.*)\.js$/, replacement: '$1' }] },
});
const { runCommand, resolveBinary } = await vite.ssrLoadModule('/src/main/exec.ts');
const { DNF_ENV, dnfAnswer, dnfUpgradeArgs, parseDnfUpgrades } = await vite.ssrLoadModule('/src/main/providers/dnf-parse.ts');

const podman = await resolveBinary('podman');
if (!podman) {
  console.error('podman is not on PATH.');
  process.exit(2);
}

/** Run podman through runCommand, printing the command line; throws when it fails. */
async function pod(args, { quiet = false, ok = [0], timeoutMs = 10 * MINUTE } = {}) {
  console.log(`$ podman ${args.join(' ')}`);
  const result = await runCommand({ file: podman, args, timeoutMs });
  if (!quiet) for (const line of result.lines) console.log(`  ${line}`);
  if (!ok.includes(result.code)) throw new Error(`podman ${args[0]} exited ${result.code}`);
  return result;
}

const packageSet = async (name) => (await pod(['exec', name, 'rpm', '-qa'], { quiet: true })).stdout.split('\n').filter(Boolean).sort();
const keyring = async (name) =>
  (await pod(['exec', name, 'rpm', '-q', 'gpg-pubkey'], { ok: [0, 1] })).stdout.split('\n').filter((l) => l.startsWith('gpg-pubkey-'));

async function prepare() {
  const name = `fate-dnf-prep-${process.pid}`;
  await pod(['pull', '-q', BASE_IMAGE], { quiet: true });
  await pod(['run', '-d', '--name', name, BASE_IMAGE, 'sleep', 'infinity'], { quiet: true });
  try {
    await pod(['exec', name, 'dnf5', 'downgrade', '-y', '-q', '--repo=fedora', ...DOWNGRADE], { quiet: true });
    for (const key of await keyring(name)) {
      // gpg-pubkey-<fingerprint>-<date>: rpmkeys deletes by fingerprint.
      await pod(['exec', name, 'rpmkeys', '--delete', key.split('-')[2]]);
    }
    if ((await keyring(name)).length > 0) throw new Error('the Fedora key is still in the keyring');
    await pod(['exec', name, 'dnf5', 'clean', 'all'], { quiet: true });
    await pod(['commit', '-q', name, PREPARED], { quiet: true });
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

async function check(mode) {
  const name = `fate-dnf-${mode}-${process.pid}`;
  console.log(`\n=== signingKeys: ${mode} ===`);
  await pod(['run', '-d', '--name', name, PREPARED, 'sleep', 'infinity'], { quiet: true });
  try {
    const listing = await pod(['exec', '-e', 'LC_ALL=C', name, 'dnf5', 'check-upgrade'], { quiet: true, ok: [0, 100] });
    const names = [...new Set(parseDnfUpgrades(listing.stdout).map((row) => row.name))];
    if (names.length === 0) throw new Error('the prepared container has nothing to upgrade');
    const keysBefore = await keyring(name);
    const packagesBefore = await packageSet(name);

    // The provider's command line, as upgradeMany builds it, minus the pkexec in front.
    const args = ['exec', '-i', '-e', 'LC_ALL=C', name, '/usr/bin/dnf5', ...dnfUpgradeArgs(names)];
    console.log(`$ podman ${args.join(' ')}   (answered by dnfAnswer('${mode}'))`);
    const answer = dnfAnswer(mode);
    const replies = [];
    const result = await runCommand({
      file: podman,
      args,
      timeoutMs: 20 * MINUTE,
      extraEnv: DNF_ENV,
      uninterruptible: true,
      answer: (tail, recent) => {
        const reply = answer(tail, recent);
        if (reply !== null) replies.push(`${tail} -> ${JSON.stringify(reply)}`);
        return reply;
      },
      onLine: (line) => {
        if (!/^\[\s*\d+\/\d+\]/.test(line)) console.log(`  ${line}`);
      },
    });
    console.log(`  exit ${result.code}; answers: ${replies.join(' | ')}`);

    const keysAfter = await keyring(name);
    const packagesAfter = await packageSet(name);
    const unchanged = JSON.stringify(packagesBefore) === JSON.stringify(packagesAfter);
    const remaining = parseDnfUpgrades(
      (await pod(['exec', '-e', 'LC_ALL=C', name, 'dnf5', 'check-upgrade'], { quiet: true, ok: [0, 100] })).stdout,
    );
    console.log(`  keyring before: ${keysBefore.join(', ') || '(empty)'}; after: ${keysAfter.join(', ') || '(empty)'}`);
    console.log(`  installed set unchanged: ${unchanged}; upgrades still listed: ${remaining.length} of ${names.length}`);

    const holds =
      mode === 'refuse'
        ? result.code !== 0 && keysAfter.length === keysBefore.length && unchanged
        : result.code === 0 && keysAfter.length > keysBefore.length && remaining.length === 0;
    console.log(`  ${mode}: ${holds ? 'HOLDS' : 'DOES NOT HOLD'}`);
    return holds;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

let ok = false;
try {
  await prepare();
  const refuse = await check('refuse');
  const accept = await check('accept');
  ok = refuse && accept;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
} finally {
  await vite.close();
}
process.exit(ok ? 0 : 1);
