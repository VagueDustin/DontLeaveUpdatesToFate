/**
 * after-pack.cjs: electron-builder hook, run after the app is assembled and before it is signed.
 *
 * On Linux it only tightens file modes (below). The macOS notes follow.
 *
 * codesign refuses a bundle carrying Finder metadata or resource forks ("resource fork, Finder
 * information, or similar detritus not allowed"). A checkout inside an iCloud-synced folder picks those
 * attributes up on every file, so they are cleared from the packed app on macOS before signing.
 */

const { execFileSync } = require('node:child_process');
const { chmodSync, lstatSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

/**
 * Linux: a package must not ship world-writable files. Electron's archive can extract with loose modes
 * (666 and 777 seen on a build machine), and the rpm and Arch package would install them as written, so
 * every file ends up 755 when anything could execute it and 644 otherwise, directories 755.
 */
function tightenModes(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      chmodSync(path, 0o755);
      tightenModes(path);
    } else {
      chmodSync(path, info.mode & 0o111 ? 0o755 : 0o644);
    }
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === 'linux') {
    tightenModes(context.appOutDir);
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;
  execFileSync('/usr/bin/xattr', ['-cr', context.appOutDir]);
};
