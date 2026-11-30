// Generate public/download/manifest.json from the built release assets.
//
// Called by the release workflow AFTER every target is built and the
// SHA-256 sums are known. It computes the real checksum and byte size of
// each asset, builds the permanent GitHub Release asset URL, and writes a
// manifest the Downloads page consumes. The manifest is therefore always
// accurate and auto-maintained — never hand-edited — so every website link
// resolves to the real published binary.
//
// Usage: node scripts/generate-manifest.mjs <tag> <asset-dir> [out]
//   tag         release tag, e.g. v1.0.30 (the manifest version is the
//                tag without the leading "v")
//   asset-dir   directory containing the built assets (the workflow's
//                artifacts/ checkout)
//   out         output path (default public/download/manifest.json)

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [tag, assetDir, outArg] = process.argv.slice(2);
if (!tag || !assetDir) {
  console.error('Usage: node scripts/generate-manifest.mjs <tag> <asset-dir> [out]');
  process.exit(2);
}
const out = path.resolve(root, outArg || 'public/download/manifest.json');
const version = tag.replace(/^v/, '');

// The per-platform downloads the Downloads page renders as cards. The
// `file` is the release asset basename; platform/arch/name label it. The
// Android TV install package (APK + INSTALL.md in one ZIP) is included
// alongside the raw APK. The all-in-one bundle and the TV source ZIP are
// published as release assets but are not per-platform cards.
const ASSETS = [
  { file: 'ChromiumCore-1.0.0-win32-x64.exe', platform: 'win32', arch: 'x64', name: 'Windows 64-bit' },
  { file: 'ChromiumCore-1.0.0-darwin-arm64.zip', platform: 'darwin', arch: 'arm64', name: 'macOS Apple Silicon' },
  { file: 'ChromiumCore-1.0.0-darwin-x64.zip', platform: 'darwin', arch: 'x64', name: 'macOS Intel' },
  { file: 'ChromiumCore-1.0.0-android-universal.apk', platform: 'android', arch: 'universal', name: 'Android TV' },
  { file: 'ChromiumCore-1.0.0-android-tv-app.zip', platform: 'android', arch: 'universal', name: 'Android TV install package' },
];

async function sha256Of(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function humanSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** Recursively find a file by basename under a directory. The workflow
 *  downloads each platform's artifact into its own subfolder, so the
 *  assets are not all in one flat directory. */
async function findByName(dir, name) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findByName(full, name);
      if (found) return found;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

const repo = 'The-Mhood/chromium';
const releases = [];
for (const asset of ASSETS) {
  const file = await findByName(assetDir, asset.file);
  if (!file) {
    console.error(`Missing expected release asset: ${asset.file} (searched ${assetDir})`);
    process.exit(1);
  }
  const stat = await fs.stat(file);
  releases.push({
    platform: asset.platform,
    arch: asset.arch,
    name: asset.name,
    file: asset.file,
    size: humanSize(stat.size),
    sha256: await sha256Of(file),
    url: `https://github.com/${repo}/releases/download/${tag}/${asset.file}`,
    tag,
  });
}

const manifest = {
  version,
  source: 'chromiumcore-source.zip',
  releases,
};
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.writeFile(out, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Manifest written: ${out}`);
for (const release of releases) {
  console.log(`  ${release.platform}/${release.arch}: ${release.file} (${release.size}) ${release.url}`);
}
