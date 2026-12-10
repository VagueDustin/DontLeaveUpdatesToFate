/**
 * check-pacman-keys.mjs: prove the pacman signing-key setting, and the key-safe scan, inside disposable
 * Arch Linux and CachyOS containers.
 *
 * The strict default (spec 5.4a) has to hold whether the key is asked for inside the transaction (a
 * packager key, Arch) or while syncing a signed database (the cachyos repository). Each target gets a
 * prepared image in which a key the update needs has been deleted from pacman's keyring, and then, each
 * from a fresh container off that image:
 *
 *   scan:   the provider's scan command lines (checkupdates, and the private-database route) as an
 *           unprivileged user with stdin closed: the keyring is unchanged.
 *   refuse: the provider's exact upgrade command line, minus pkexec because the container is already
 *           root, through the real `runCommand` with the real `pacmanAnswer('refuse')`: pacman asks for
 *           the key, is told no, and stops; the key is not imported and the installed set is unchanged.
 *   accept: the same with `pacmanAnswer('accept')`: the key is imported, and on Arch the upgrade
 *           completes.
 *
 * Nothing runs on the host but podman, rootless. Deliberately not part of `npm run verify`: it downloads
 * packages. Run it with:
 *
 *   node scripts/check-pacman-keys.mjs [arch|cachyos ...]
 *
 * The Arch target uses an archlinux image from a few weeks back, so updates are pending; pacman-contrib
 * and fakeroot are installed into it from the Arch Linux Archive snapshot of that day, so nothing else
 * moves. The CachyOS key question comes while syncing, before anything is upgraded, so its image needs no
 * pending updates. Exits non-zero when any check does not hold. Leaves no container behind.
 */

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createServer } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MINUTE = 60_000;
const USER = 'dev';
const DB_DIR = '/tmp/fate-pacman-db-1000';

const TARGETS = {
  arch: {
    base: 'docker.io/library/archlinux:base-20261101.0.620205',
    prepared: 'localhost/fate-pacman-keycheck-arch:latest',
    /** The Arch Linux Archive snapshot the base image was built from. */
    archive: 'https://archive.archlinux.org/repos/2026/11/01/$repo/os/$arch',
    /** Upgraded fully when the key is accepted; the key is a packager key, asked about in the transaction. */
    acceptCompletes: true,
  },
  cachyos: {
    base: 'docker.io/cachyos/cachyos:latest',
    prepared: 'localhost/fate-pacman-keycheck-cachyos:latest',
    archive: null,
    /** The key signs the cachyos database. Imported at the prompt, it still lacks a local signature. */
    acceptCompletes: false,
  },
};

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
const {
  PACMAN_ENV,
  pacmanAnswer,
  pacmanQueryArgs,
  pacmanSyncArgs,
  pacmanUpgradeArgs,
  parseCheckupdates,
  parsePacmanKeyQuestions,
  parsePacmanUnknownKeys,
} = await vite.ssrLoadModule('/src/main/providers/pacman-parse.ts');

const podman = await resolveBinary('podman');
if (!podman) {
  console.error('podman is not on PATH.');
  process.exit(2);
}

/** Run podman through runCommand, printing the command line; throws when it fails. */
async function pod(args, { quiet = false, ok = [0], timeoutMs = 20 * MINUTE } = {}) {
  console.log(`$ podman ${args.join(' ')}`);
  const result = await runCommand({ file: podman, args, timeoutMs });
  if (!quiet) for (const line of result.lines) console.log(`  ${line}`);
  if (!ok.includes(result.code)) throw new Error(`podman ${args[0]} exited ${result.code}`);
  return result;
}

const exec = (name, args, options) => pod(['exec', '-e', 'LC_ALL=C', name, ...args], options);
const asUser = (name, args, options) => pod(['exec', '-u', USER, '-e', 'LC_ALL=C', name, ...args], options);

/**
 * The keyring, one entry per key: its primary fingerprint, then its subkeys'. pacman names a key by the
 * id of the subkey that made the signature, so a key is found by any of its fingerprints.
 */
async function keyring(name) {
  const listing = await exec(name, ['gpg', '--homedir', '/etc/pacman.d/gnupg', '--with-colons', '--list-keys'], { quiet: true });
  const keys = [];
  for (const line of listing.stdout.split('\n')) {
    if (line.startsWith('pub:')) keys.push([]);
    else if (line.startsWith('fpr:') && keys.length > 0) keys.at(-1).push(line.split(':')[9]);
  }
  return keys.map((fprs) => fprs.join(' ')).sort();
}
const has = (keys, id) => keys.some((key) => key.split(' ').some((fpr) => fpr.endsWith(id.toUpperCase())));
const packageSet = async (name) => (await exec(name, ['pacman', '-Q'], { quiet: true, ok: [0, 1] })).stdout.split('\n').filter(Boolean).sort();

/** The key that signed one of the pending updates (Arch: a packager), read from the downloaded signatures. */
async function packagerKey(name) {
  await exec(name, ['pacman', '-Syuw', '--noconfirm'], { quiet: true });
  const sigs = (await exec(name, ['find', '/var/cache/pacman/pkg', '-name', '*.sig'], { quiet: true })).stdout.split('\n').filter(Boolean);
  for (const sig of sigs.sort()) {
    const packets = await exec(name, ['gpg', '--list-packets', sig], { quiet: true, ok: [0, 2] });
    const issuer = /issuer fpr v4 ([0-9A-F]{40})/.exec(packets.stdout)?.[1];
    if (issuer) return issuer;
  }
  throw new Error('no signature found among the pending updates');
}

/** The key that signs the cachyos repository's database. */
async function cachyosKey(name) {
  const listing = await exec(name, ['gpg', '--homedir', '/etc/pacman.d/gnupg', '--with-colons', '--list-keys', 'admin@cachyos.org'], { quiet: true });
  const fpr = /^fpr:+([0-9A-F]{40}):/m.exec(listing.stdout)?.[1];
  if (!fpr) throw new Error('the CachyOS key is not in the keyring to begin with');
  return fpr;
}

async function prepare(id, target) {
  const name = `fate-pacman-prep-${id}-${process.pid}`;
  await pod(['pull', '-q', target.base], { quiet: true });
  await pod(['run', '-d', '--name', name, target.base, 'sleep', 'infinity'], { quiet: true });
  try {
    await exec(name, ['useradd', '-m', '-u', '1000', USER], { quiet: true, ok: [0, 9] });
    if (target.archive) {
      // pacman-contrib and fakeroot from the base image's own day, so nothing else is upgraded.
      await exec(name, ['cp', '/etc/pacman.d/mirrorlist', '/root/mirrorlist.orig'], { quiet: true });
      await runCommand({
        file: podman,
        args: ['exec', '-i', name, 'tee', '/etc/pacman.d/mirrorlist'],
        timeoutMs: MINUTE,
        input: `Server = ${target.archive}\n`,
      });
      await exec(name, ['pacman', '-Sy', '--noconfirm', '--needed', 'pacman-contrib', 'fakeroot'], { quiet: true });
      await exec(name, ['cp', '/root/mirrorlist.orig', '/etc/pacman.d/mirrorlist'], { quiet: true });
    }
    const key = id === 'arch' ? await packagerKey(name) : await cachyosKey(name);
    const before = await keyring(name);
    await exec(name, ['pacman-key', '--delete', key], { quiet: true });
    const after = await keyring(name);
    console.log(`  deleted key ${key}: keyring ${before.length} -> ${after.length} primary keys`);
    if (after.length >= before.length) throw new Error(`key ${key} is still in the keyring`);
    // Leave nothing synced or downloaded: each check starts from pacman's own state.
    await exec(name, ['find', '/var/lib/pacman/sync', '/var/cache/pacman/pkg', '-mindepth', '1', '-delete'], { quiet: true });
    await pod(['commit', '-q', name, target.prepared], { quiet: true });
    return key;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

/** The scan's command lines as the user, stdin closed: never a key import, whatever pacman meets. */
async function checkScan(id, target, key) {
  const name = `fate-pacman-scan-${id}-${process.pid}`;
  console.log(`\n=== ${id}: scan as ${USER} ===`);
  await pod(['run', '-d', '--name', name, target.prepared, 'sleep', 'infinity'], { quiet: true });
  try {
    const keysBefore = await keyring(name);
    const contrib = await asUser(name, ['checkupdates'], { ok: [0, 1, 2] });
    console.log(`  checkupdates: exit ${contrib.code}, ${parseCheckupdates(contrib.stdout).length} update(s)`);

    await asUser(name, ['mkdir', '-m', '700', DB_DIR], { quiet: true });
    await asUser(name, ['ln', '-s', '/var/lib/pacman/local', `${DB_DIR}/local`], { quiet: true });
    // Without fakeroot first, to show why the probe requires it.
    await asUser(name, ['/usr/bin/pacman', '-Sy', '--dbpath', DB_DIR, '--logfile', '/dev/null'], { ok: [1] });
    const sync = await asUser(name, ['/usr/bin/fakeroot', ...pacmanSyncArgs('/usr/bin/pacman', DB_DIR)], { ok: [0, 1] });
    const query = await asUser(name, ['/usr/bin/pacman', ...pacmanQueryArgs(DB_DIR)], { quiet: true, ok: [0, 1] });
    const unknown = parsePacmanUnknownKeys(`${sync.stdout}\n${sync.stderr}`);
    console.log(
      `  private route: sync exit ${sync.code}, ${parseCheckupdates(query.stdout).length} update(s); ` +
        `unknown keys named: ${unknown.map((k) => `${k.repo} ${k.id}`).join(', ') || 'none'}`,
    );

    const keysAfter = await keyring(name);
    const unchanged = JSON.stringify(keysBefore) === JSON.stringify(keysAfter) && !has(keysAfter, key);
    console.log(`  keyring before: ${keysBefore.length}; after: ${keysAfter.length}; deleted key still absent: ${!has(keysAfter, key)}`);
    const holds = unchanged && (id === 'arch' ? contrib.code === 0 && sync.code === 0 : unknown.length > 0);
    console.log(`  scan: ${holds ? 'HOLDS' : 'DOES NOT HOLD'}`);
    return holds;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

async function checkUpgrade(id, target, key, mode) {
  const name = `fate-pacman-${mode}-${id}-${process.pid}`;
  console.log(`\n=== ${id}: signingKeys ${mode} ===`);
  await pod(['run', '-d', '--name', name, target.prepared, 'sleep', 'infinity'], { quiet: true });
  try {
    const keysBefore = await keyring(name);
    const packagesBefore = await packageSet(name);

    // The provider's command line, as upgradeMany builds it, minus the pkexec in front.
    const args = ['exec', '-i', '-e', 'LC_ALL=C', name, '/usr/bin/pacman', ...pacmanUpgradeArgs()];
    console.log(`$ podman ${args.join(' ')}   (answered by pacmanAnswer('${mode}'))`);
    const answer = pacmanAnswer(mode);
    const replies = [];
    const result = await runCommand({
      file: podman,
      args,
      timeoutMs: 30 * MINUTE,
      extraEnv: PACMAN_ENV,
      uninterruptible: true,
      answer: (tail, recent) => {
        const reply = answer(tail, recent);
        if (reply !== null) replies.push(`${tail} -> ${JSON.stringify(reply)}`);
        return reply;
      },
      onLine: (line) => {
        if (!/downloading\.\.\.$|^(upgrading|installing) /.test(line)) console.log(`  ${line}`);
      },
    });
    console.log(`  exit ${result.code}; answers: ${replies.join(' | ')}`);

    const questions = parsePacmanKeyQuestions(result.lines.join('\n'));
    const keysAfter = await keyring(name);
    const packagesAfter = await packageSet(name);
    const unchanged = JSON.stringify(packagesBefore) === JSON.stringify(packagesAfter);
    console.log(`  key questions: ${questions.map((q) => `${q.id} ${q.answer}${q.imported ? ' (imported)' : ''}`).join(', ') || 'none'}`);
    console.log(`  keyring before: ${keysBefore.length}; after: ${keysAfter.length}; deleted key ${key} present after: ${has(keysAfter, key)}`);
    console.log(`  installed set unchanged: ${unchanged} (${packagesBefore.length} packages)`);

    let holds;
    if (mode === 'refuse') {
      holds =
        questions.length > 0 &&
        questions.every((q) => q.answer === 'no') &&
        result.code !== 0 &&
        JSON.stringify(keysBefore) === JSON.stringify(keysAfter) &&
        unchanged;
    } else {
      const accepted = questions.filter((q) => q.imported);
      const imported =
        accepted.length > 0 &&
        keysAfter.length > keysBefore.length &&
        accepted.every((q) => has(keysAfter, q.id) && !has(keysBefore, q.id));
      holds = imported && (!target.acceptCompletes || (result.code === 0 && !unchanged));
      if (target.acceptCompletes) {
        const remaining = await exec(name, ['pacman', '-Qu'], { quiet: true, ok: [0, 1] });
        console.log(`  upgrades still pending: ${parseCheckupdates(remaining.stdout).length}`);
      }
    }
    console.log(`  ${mode}: ${holds ? 'HOLDS' : 'DOES NOT HOLD'}`);
    return holds;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

const chosen = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(TARGETS);
let ok = true;
try {
  for (const id of chosen) {
    const target = TARGETS[id];
    if (!target) throw new Error(`unknown target ${id}; use ${Object.keys(TARGETS).join(' or ')}`);
    console.log(`\n##### ${id} (${target.base})`);
    const key = await prepare(id, target);
    const scan = await checkScan(id, target, key);
    const refuse = await checkUpgrade(id, target, key, 'refuse');
    const accept = await checkUpgrade(id, target, key, 'accept');
    console.log(`\n${id}: scan ${scan ? 'holds' : 'FAILS'}, refuse ${refuse ? 'holds' : 'FAILS'}, accept ${accept ? 'holds' : 'FAILS'}`);
    ok = ok && scan && refuse && accept;
  }
} catch (error) {
  ok = false;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await vite.close();
}
process.exit(ok ? 0 : 1);
