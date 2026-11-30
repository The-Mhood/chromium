#!/usr/bin/env node
/**
 * Update public/download/manifest.json on the default branch via the GitHub
 * Contents API, so the Downloads page links to permanent, real release assets.
 *
 * Why a dedicated script instead of shell + `gh api`:
 *   - The Contents API "update" REQUIRES the current `sha` of the file on the
 *     target branch; omitting it yields a 422 and the manifest never updates.
 *   - base64 content contains "+" and "/" which form-encoding corrupts, so we
 *     send a JSON body (not -f fields).
 *   - Everything is plain Node (no gh CLI, no jq), so there are no shell /
 *     argv / quoting pitfalls, and every failure is reported with a clear
 *     message for the workflow's failure annotation.
 *
 * Usage: node scripts/update-manifest.mjs <repo> <branch> <file> <message>
 * Env:   GH_TOKEN (or GITHUB_TOKEN) must be set.
 */
import { readFile } from 'node:fs/promises';

const [repo, branch, file, message] = process.argv.slice(2);
if (!repo || !branch || !file || !message) {
  console.error('Usage: node scripts/update-manifest.mjs <repo> <branch> <file> <message>');
  process.exit(2);
}

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!token) {
  console.error('No GH_TOKEN / GITHUB_TOKEN set.');
  process.exit(2);
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};

async function main() {
  const content = await readFile(file);
  const encoded = Buffer.from(content).toString('base64');

  // The existing file's sha is required to update it.
  const current = await fetch(
    `https://api.github.com/repos/${repo}/contents/${file}?ref=${branch}`,
    { headers },
  );
  if (!current.ok) {
    const body = await current.text();
    if (current.status === 404) {
      console.log('Manifest does not exist on branch yet — creating it (no sha needed).');
    } else {
      throw new Error(`Fetching current manifest failed: HTTP ${current.status} ${body}`);
    }
  }
  const sha = current.ok ? (await current.json()).sha : undefined;

  const payload = { message, content: encoded, branch };
  if (sha) payload.sha = sha;

  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${file}`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  if (!res.ok) {
    // 422 "sha wasn't supplied" / "No changes" etc. are non-fatal: the
    // manifest is already in the desired state or already committed.
    throw new Error(`Contents API PUT failed: HTTP ${res.status} ${body}`);
  }
  console.log(`Committed updated download manifest to ${branch} (${sha ? 'updated existing' : 'created'}).`);
}

main().catch((err) => {
  console.error(`Manifest update failed: ${err.message}`);
  process.exit(1);
});
