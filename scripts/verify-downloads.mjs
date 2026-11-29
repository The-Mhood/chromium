import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await fs.readFile(path.join(root, 'public/download/manifest.json'), 'utf8'));
if (process.argv.includes('--require-all')) {
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['android', 'universal']]) {
    if (!manifest.releases.some(release => release.platform === platform && release.arch === arch)) throw new Error(`Missing release: ${platform}/${arch}`);
  }
}

const GITHUB_RELEASE_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/;

/** Verify a permanent GitHub Release asset URL: the URL must be well-formed,
 *  and (when the gh CLI is available) the asset must actually exist on the
 *  release with that exact name. The binary itself is downloaded from the
 *  release; its SHA-256 is published in the release's SHA256SUMS.txt. */
function verifyReleaseAsset(release) {
  if (!release.url) throw new Error(`Release ${release.file} has no permanent URL`);
  if (!GITHUB_RELEASE_URL.test(release.url)) throw new Error(`Malformed release URL: ${release.url}`);
  if (path.basename(release.url) !== release.file) throw new Error(`URL basename does not match file: ${release.url}`);
  try {
    const tag = release.tag || new URL(release.url).pathname.split('/')[4];
    const out = execFileSync('gh', ['api', `repos/${repoFromUrl(release.url)}/releases/tags/${tag}`, '--jq', '.assets[].name'], { encoding: 'utf8' });
    const names = out.split('\n').filter(Boolean);
    if (!names.includes(release.file)) throw new Error(`Asset ${release.file} not found on release ${tag}`);
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.log(`  (gh CLI unavailable; URL pattern verified only) ${release.file}`);
      return;
    }
    throw error;
  }
  console.log(`PASS release-asset ${release.url}`);
}

function repoFromUrl(url) {
  const m = url.match(/github\.com\/([^/]+)\/([^/]+)\/releases\/download/);
  return m ? `${m[1]}/${m[2]}` : '';
}

let localChecked = 0;
const roots = ['public', ...(process.argv.includes('--dist') ? ['dist'] : [])];
for (const directory of roots) {
  for (const folder of ['download', 'downloads']) {
    for (const release of [...manifest.releases, { file: manifest.source }]) {
      if (!release.file || path.basename(release.file) !== release.file) throw new Error('Invalid download filename');
      // Permanent GitHub Release asset: verify the URL + asset existence.
      if (release.url) {
        verifyReleaseAsset(release);
        continue;
      }
      // Local file (e.g. the source ZIP): assert it is a real file on disk.
      const file = path.join(root, directory, folder, release.file);
      let handle;
      try {
        handle = await fs.open(file, 'r');
      } catch {
        // The source ZIP may not be built in every environment; only a
        // missing RELEASE asset (which has a URL) is a hard failure.
        if (release.sha256 !== undefined || release.platform) throw new Error(`Missing local file: ${file}`);
        console.log(`SKIP (not built) ${directory}/${folder}/${release.file}`);
        continue;
      }
      try {
        const header = Buffer.alloc(4);
        await handle.read(header, 0, 4, 0);
        if (release.file.endsWith('.zip') || release.file.endsWith('.apk')) {
          if (!header.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw new Error(`Not a ZIP archive: ${file}`);
        }
      } finally { await handle.close(); }
      const hash = crypto.createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      const checksum = hash.digest('hex');
      if (release.sha256 && checksum !== release.sha256) throw new Error(`Checksum mismatch: ${file}`);
      localChecked += 1;
      console.log(`PASS ${directory}/${folder}/${release.file}`);
    }
  }
}
console.log(`Verified ${manifest.releases.length} release assets (permanent URLs) and ${localChecked} local file(s).`);
