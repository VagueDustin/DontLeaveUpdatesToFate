/**
 * check-aur-keys.mjs: prove the AUR provider's command lines, and the signing-key setting, with paru and
 * yay inside a disposable CachyOS container.
 *
 * An AUR upgrade can meet two kinds of key: a pacman keyring key, for a repository package the AUR
 * package depends on, and a source signing key from a PKGBUILD's `validpgpkeys`, which the helper
 * imports into the user's own GnuPG keyring. The prepared image has paru and yay from the CachyOS
 * repositories, a user `dev` with passwordless sudo (the helpers refuse to run as root), an old pfetch
 * built from the AUR (so one AUR update is pending), and the packager key that signs `cowsay` deleted
 * from pacman's keyring. Then, for each helper, each from a fresh container off that image:
 *
 *   scan:    `<helper> -Qua` as dev, stdin closed: lists pfetch.
 *   upgrade: the provider's refuse-mode command line for pfetch: exit 0, pfetch upgraded.
 *   refuse, pacman key: the same for cowsay-cthulhu (depends on cowsay): the key is declined, nothing
 *            is installed, the keyring is unchanged.
 *   refuse, source key: the same for neofetch (its source is a signed git commit): the key is not
 *            imported into dev's keyring, nothing is installed.
 *   accept:  the accept-mode command line for both: both keys imported, both installed.
 *
 * The command line is exactly `aurUpgradeArgs` with `/usr/bin/sudo` in place of pkexec (a container has
 * no polkit agent), run through the real `runCommand`, with the real `aurAnswer` where the provider
 * uses it. Nothing runs on the host but podman, rootless. Deliberately not part of `npm run verify`: it
 * builds packages from the AUR. Run it with:
 *
 *   node scripts/check-aur-keys.mjs [paru|yay ...] [--fixtures <dir>]
 *
 * With `--fixtures`, each run's logged lines are written there as `aur-<helper>-<check>.txt`. Exits
 * non-zero when any check does not hold. Leaves no container behind; the prepared image is kept.
 */

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MINUTE = 60_000;
const USER = 'dev';
const BASE = 'docker.io/cachyos/cachyos:latest';
const PREPARED = 'localhost/fate-aur-keycheck:latest';
/** pfetch 1.10.0-1 in its AUR repository; the current release is newer. */
const OLD_PFETCH = '56444e6';
/** neofetch's PKGBUILD names this key in validpgpkeys (Dylan Araps). */
const SOURCE_KEY = '46D62DD9F1DE636E';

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
  AUR_ENV,
  aurAnswer,
  aurNeedsAnswers,
  aurOutdatedArgs,
  aurUpgradeArgs,
  parseAurOutdated,
  parseAurImportedSourceKeys,
  parseAurMissingSourceKeys,
  parseAurPacmanKeys,
  aurPacmanKeyRefused,
} = await vite.ssrLoadModule('/src/main/providers/aur-parse.ts');

const podman = await resolveBinary('podman');
if (!podman) {
  console.error('podman is not on PATH.');
  process.exit(2);
}

const argv = process.argv.slice(2);
const fixturesAt = argv.indexOf('--fixtures');
const fixtures = fixturesAt >= 0 ? argv.splice(fixturesAt, 2)[1] : null;

async function pod(args, { quiet = false, ok = [0], timeoutMs = 30 * MINUTE, input } = {}) {
  console.log(`$ podman ${args.join(' ')}`);
  const result = await runCommand({ file: podman, args, timeoutMs, input });
  if (!quiet) for (const line of result.lines) console.log(`  ${line}`);
  if (!ok.includes(result.code)) {
    if (quiet) for (const line of result.lines.slice(-15)) console.log(`  ${line}`);
    throw new Error(`podman ${args[0]} exited ${result.code}`);
  }
  return result;
}
const exec = (name, args, options) => pod(['exec', '-e', 'LC_ALL=C', name, ...args], options);
const asUser = (name, args, options) => pod(['exec', '-u', USER, '-w', `/home/${USER}`, '-e', 'LC_ALL=C', name, ...args], options);

const pacmanKeys = async (name) =>
  (await exec(name, ['gpg', '--homedir', '/etc/pacman.d/gnupg', '--with-colons', '--list-keys'], { quiet: true })).stdout
    .split('\n')
    .filter((line) => line.startsWith('fpr:'))
    .map((line) => line.split(':')[9]);
const hasKey = (fprs, id) => fprs.some((fpr) => fpr.endsWith(id.toUpperCase()));
const userHasKey = async (name, id) => (await asUser(name, ['gpg', '--list-keys', id], { quiet: true, ok: [0, 2] })).code === 0;
const installed = async (name, pkg) => {
  const result = await exec(name, ['pacman', '-Q', pkg], { quiet: true, ok: [0, 1] });
  return result.code === 0 ? result.stdout.trim().split(' ')[1] : null;
};

async function prepare() {
  const name = `fate-aur-prep-${process.pid}`;
  await pod(['pull', '-q', BASE], { quiet: true });
  await pod(['run', '-d', '--name', name, BASE, 'sleep', 'infinity'], { quiet: true });
  try {
    // A rootless container cannot apply pacman's sandbox.
    await exec(name, ['sed', '-i', '/\\[options\\]/a DisableSandboxNetwork\\nDisableSandboxFilesystem', '/etc/pacman.conf'], { quiet: true });
    // Post-transaction hooks can fail in a container; the packages are installed regardless.
    await exec(name, ['pacman', '-Syu', '--noconfirm', '--needed', 'base-devel', 'git', 'sudo', 'paru', 'yay'], { quiet: true, ok: [0, 1] });
    await exec(name, ['useradd', '-m', '-u', '1000', USER], { quiet: true, ok: [0, 9] });
    await pod(['exec', '-i', name, 'tee', `/etc/sudoers.d/${USER}`], { quiet: true, input: `${USER} ALL=(ALL) NOPASSWD: ALL\n` });
    await asUser(name, ['git', 'clone', '-q', 'https://aur.archlinux.org/pfetch.git'], { quiet: true });
    await asUser(name, ['git', '-C', 'pfetch', 'checkout', '-q', OLD_PFETCH], { quiet: true });
    await pod(['exec', '-u', USER, '-w', `/home/${USER}/pfetch`, name, 'makepkg', '-si', '--noconfirm'], { quiet: true });

    // The packager key that signs cowsay, which cowsay-cthulhu depends on.
    await exec(name, ['pacman', '-Sw', '--noconfirm', 'cowsay'], { quiet: true });
    const sig = (await exec(name, ['sh', '-c', 'ls /var/cache/pacman/pkg/cowsay-*.sig'], { quiet: true })).stdout.trim().split('\n')[0];
    const packets = await exec(name, ['gpg', '--list-packets', sig], { quiet: true, ok: [0, 2] });
    const issuer = /issuer fpr v4 ([0-9A-F]{40})/.exec(packets.stdout)?.[1];
    if (!issuer) throw new Error('no issuer in the cowsay signature');
    const listing = await exec(name, ['gpg', '--homedir', '/etc/pacman.d/gnupg', '--with-colons', '--list-keys', issuer], { quiet: true });
    const primary = /^fpr:+([0-9A-F]{40}):/m.exec(listing.stdout)?.[1];
    await exec(name, ['pacman-key', '--delete', primary], { quiet: true });
    if (hasKey(await pacmanKeys(name), issuer)) throw new Error(`key ${issuer} is still in the keyring`);
    console.log(`  deleted packager key ${primary} (signs cowsay)`);

    // Every check starts with nothing cached and an empty user keyring, the source key not in it.
    await exec(name, ['find', '/var/cache/pacman/pkg', '-mindepth', '1', '-delete'], { quiet: true });
    await asUser(name, ['rm', '-rf', 'pfetch', '.gnupg', '.cache'], { quiet: true });
    await pod(['commit', '-q', name, PREPARED], { quiet: true });
    return issuer;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

/** One run of the provider's upgrade command line, as dev, through the real runCommand. */
async function upgrade(name, helper, mode, names, fixture) {
  const args = aurUpgradeArgs(helper, mode, '/usr/bin/sudo', names);
  const answers = aurNeedsAnswers(helper, mode);
  const command = ['exec', ...(answers ? ['-i'] : []), '-u', USER, '-w', `/home/${USER}`, '-e', 'LC_ALL=C', name, helper, ...args];
  console.log(`$ podman ${command.join(' ')}${answers ? `   (answered by aurAnswer('${mode}'))` : ''}`);
  const answer = aurAnswer(mode);
  const replies = [];
  const result = await runCommand({
    file: podman,
    args: command,
    timeoutMs: 30 * MINUTE,
    extraEnv: AUR_ENV,
    answer: answers
      ? (tail, recent) => {
          const reply = answer(tail, recent);
          if (reply !== null) replies.push(`${tail} -> ${JSON.stringify(reply)}`);
          return reply;
        }
      : undefined,
    onLine: (line) => {
      if (/Import|key|gpg|error|ERROR|FAILED|Proceed|==>$|^::/.test(line)) console.log(`  ${line}`);
    },
  });
  console.log(`  exit ${result.code}${answers ? `; answers: ${replies.join(' | ') || 'none'}` : ''}`);
  if (fixtures && fixture) {
    const path = join(fixtures, `aur-${helper}-${fixture}.txt`);
    await writeFile(path, `${result.lines.join('\n')}\n`);
    console.log(`  wrote ${path}`);
  }
  return result;
}

async function inContainer(label, body) {
  const name = `fate-aur-${label}-${process.pid}`;
  console.log(`\n=== ${label} ===`);
  await pod(['run', '-d', '--name', name, PREPARED, 'sleep', 'infinity'], { quiet: true });
  try {
    const holds = await body(name);
    console.log(`  ${label}: ${holds ? 'HOLDS' : 'DOES NOT HOLD'}`);
    return holds;
  } finally {
    await pod(['rm', '-f', '-t', '0', name], { quiet: true, ok: [0, 1, 2, 125] });
  }
}

async function checkHelper(helper, packagerKey) {
  const results = {};

  results.scan = await inContainer(`${helper}-scan`, async (name) => {
    const listing = await pod(['exec', '-u', USER, '-w', `/home/${USER}`, '-e', 'LC_ALL=C', name, helper, ...aurOutdatedArgs()], { ok: [0, 1] });
    const rows = parseAurOutdated(listing.stdout);
    console.log(`  rows: ${rows.map((r) => `${r.name} ${r.current} -> ${r.available}`).join(', ') || 'none'}`);
    return rows.some((row) => row.name === 'pfetch' && row.current === '1.10.0-1');
  });

  results.upgrade = await inContainer(`${helper}-upgrade`, async (name) => {
    const result = await upgrade(name, helper, 'refuse', ['pfetch'], 'upgrade');
    const after = await installed(name, 'pfetch');
    const again = await pod(['exec', '-u', USER, '-w', `/home/${USER}`, '-e', 'LC_ALL=C', name, helper, ...aurOutdatedArgs()], { quiet: true, ok: [0, 1] });
    console.log(`  pfetch now ${after}; still listed: ${parseAurOutdated(again.stdout).some((r) => r.name === 'pfetch')}`);
    return result.code === 0 && after !== '1.10.0-1' && !parseAurOutdated(again.stdout).some((r) => r.name === 'pfetch');
  });

  results.refusePacmanKey = await inContainer(`${helper}-refuse-pacman-key`, async (name) => {
    const before = await pacmanKeys(name);
    const result = await upgrade(name, helper, 'refuse', ['cowsay-cthulhu'], 'refuse-pacman-key');
    const after = await pacmanKeys(name);
    const text = result.lines.join('\n');
    const keys = parseAurPacmanKeys(text, 'refuse');
    const cowsay = await installed(name, 'cowsay');
    const target = await installed(name, 'cowsay-cthulhu');
    console.log(`  key questions: ${keys.map((k) => `${k.id} ${k.answer}`).join(', ') || 'none'}; refused line: ${aurPacmanKeyRefused(text)}`);
    console.log(`  keyring unchanged: ${JSON.stringify(before) === JSON.stringify(after)}; key present: ${hasKey(after, packagerKey)}; cowsay ${cowsay}; cowsay-cthulhu ${target}`);
    return result.code !== 0 && keys.length > 0 && aurPacmanKeyRefused(text) && JSON.stringify(before) === JSON.stringify(after) && !cowsay && !target;
  });

  results.refuseSourceKey = await inContainer(`${helper}-refuse-source-key`, async (name) => {
    const result = await upgrade(name, helper, 'refuse', ['neofetch'], 'refuse-source-key');
    const text = result.lines.join('\n');
    const missing = parseAurMissingSourceKeys(text);
    const imported = parseAurImportedSourceKeys(text);
    const has = await userHasKey(name, SOURCE_KEY);
    const target = await installed(name, 'neofetch');
    console.log(`  missing: ${missing.map((k) => `${k.id} (${k.pkg})`).join(', ') || 'none'}; imported: ${imported.length}; in dev's keyring: ${has}; neofetch ${target}`);
    return result.code !== 0 && missing.some((k) => k.id === SOURCE_KEY) && imported.length === 0 && !has && !target;
  });

  results.accept = await inContainer(`${helper}-accept`, async (name) => {
    const result = await upgrade(name, helper, 'accept', ['cowsay-cthulhu', 'neofetch'], 'accept');
    const text = result.lines.join('\n');
    const pacmanAccepted = parseAurPacmanKeys(text, 'accept').filter((k) => k.imported);
    const sourceAccepted = parseAurImportedSourceKeys(text);
    const keyring = await pacmanKeys(name);
    const has = await userHasKey(name, SOURCE_KEY);
    const both = (await installed(name, 'cowsay-cthulhu')) && (await installed(name, 'neofetch'));
    console.log(
      `  pacman keys accepted: ${pacmanAccepted.map((k) => k.id).join(', ') || 'none'}; source keys accepted: ${sourceAccepted.map((k) => k.id).join(', ') || 'none'}`,
    );
    console.log(`  packager key present: ${hasKey(keyring, packagerKey)}; source key in dev's keyring: ${has}; both installed: ${Boolean(both)}`);
    return result.code === 0 && pacmanAccepted.length > 0 && sourceAccepted.some((k) => k.id === SOURCE_KEY) && hasKey(keyring, packagerKey) && has && Boolean(both);
  });

  return results;
}

const chosen = argv.length > 0 ? argv : ['paru', 'yay'];
let ok = true;
try {
  const packagerKey = await prepare();
  for (const helper of chosen) {
    if (helper !== 'paru' && helper !== 'yay') throw new Error(`unknown helper ${helper}; use paru or yay`);
    const results = await checkHelper(helper, packagerKey);
    console.log(`\n${helper}: ${Object.entries(results).map(([check, holds]) => `${check} ${holds ? 'holds' : 'FAILS'}`).join(', ')}`);
    ok = ok && Object.values(results).every(Boolean);
  }
} catch (error) {
  ok = false;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await vite.close();
}
process.exit(ok ? 0 : 1);
