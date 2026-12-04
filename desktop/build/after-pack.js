'use strict';
// Gives the Windows program its icon and name. electron-builder normally does this
// with a Windows-only tool; doing it here lets the installer be built on any system.
const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const { productFilename, info } = context.packager.appInfo ? { productFilename: context.packager.appInfo.productFilename, info: context.packager.appInfo } : {};
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const icon = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico')));
  for (const group of ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map((i) => i.data));
  }

  const [version] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const [major, minor, patch] = info.version.split('.').map(Number);
  version.setFileVersion(major, minor, patch, 0);
  version.setProductVersion(major, minor, patch, 0);
  for (const lang of version.getAllLanguagesForStringValues()) {
    version.setStringValues(lang, {
      ProductName: info.productName, FileDescription: info.productName, CompanyName: info.productName,
      InternalName: info.productName, OriginalFilename: `${productFilename}.exe`,
      FileVersion: info.version, ProductVersion: info.version, LegalCopyright: '',
    });
  }
  version.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
};
