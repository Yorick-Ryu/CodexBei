const fs = require('node:fs');
const { validateAppRelease } = require('../worker/updates.cjs');

const artifactSuffixes = {
  'darwin-aarch64': 'aarch64-apple-darwin.app.tar.gz',
  'darwin-x86_64': 'x86_64-apple-darwin.app.tar.gz',
  'windows-aarch64': 'arm64-setup.exe',
  'windows-x86_64': 'x64-setup.exe',
};

function prepareGitHubUpdate(metadata) {
  const release = validateAppRelease(metadata);
  if (!release || Object.keys(release.platforms).length !== Object.keys(artifactSuffixes).length) {
    throw Error('All four signed platforms are required');
  }
  const base = `https://github.com/Yorick-Ryu/CodexBei/releases/download/v${release.version}/`;
  const platforms = Object.fromEntries(Object.entries(artifactSuffixes).map(([platform, suffix]) => {
    const { url, signature } = release.platforms[platform];
    const name = `CodexBei_${release.version}_${suffix}`;
    if (!new URL(url).pathname.endsWith('/' + name)) throw Error(`Unexpected update artifact for ${platform}`);
    return [platform, { url: new URL(name, base).href, signature }];
  }));
  return { ...release, platforms };
}

if (require.main === module) {
  try {
    const [input, output] = process.argv.slice(2);
    if (process.argv.length !== 4) throw Error('Usage: node scripts/prepare-github-update.cjs <app-release.json> <latest.json>');
    const manifest = prepareGitHubUpdate(JSON.parse(fs.readFileSync(input, 'utf8')));
    fs.writeFileSync(output, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { prepareGitHubUpdate };
