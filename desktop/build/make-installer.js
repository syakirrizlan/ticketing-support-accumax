'use strict';
// Builds dist/Accumax-Support-Desk-Setup-<version>.exe:
//   1. electron-builder lays out the Windows program in dist/win-unpacked
//   2. NSIS (makensis) wraps that folder into a one-file installer
// Needs makensis on the PATH: "apt-get install nsis", "brew install makensis" or "choco install nsis".
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { version } = require('../package.json');

const root = path.join(__dirname, '..');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
const flag = process.platform === 'win32' ? '/' : '-';

run('npx', ['electron-builder', '--win', 'dir', '--x64']);
const out = path.join(root, 'dist', `Accumax-Support-Desk-Setup-${version}.exe`);
run('makensis', [`${flag}V2`, `${flag}DVERSION=${version}`, `${flag}DSRC=${path.join(root, 'dist', 'win-unpacked')}`, `${flag}DOUT=${out}`, path.join('build', 'installer.nsi')]);
console.log(`\nInstaller ready: ${out}`);
