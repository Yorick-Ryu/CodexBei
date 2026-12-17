#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { validateManifest } = require('../worker/lib/template-policy.cjs');
const { resolveResponse } = require('../worker/lib/version-request.cjs');
const { validateAppRelease } = require('../worker/updates.cjs');
const { origin } = require('../worker/releases.cjs');
const { createStore } = require('./lib/release-store.cjs');
const { checkDeployment } = require('./publish-app-release.cjs');
const root = path.resolve(__dirname, '..');
async function main() {
  const args = process.argv.slice(2);
  const allowed = new Set(['--validate-only', '--token-file', '--release-credentials-file', '--apply', '--preserve-triggers', '--publish-routes']);
  const publishRoutes = args.includes('--publish-routes');
  let tokenFile, releaseCredentialsFile;
  for (let i = 0; i < args.length; i++) {
    if (!allowed.has(args[i])) throw Error('Unknown argument');
    if (args[i] === '--token-file') tokenFile = args[++i];
    else if (args[i] === '--release-credentials-file') releaseCredentialsFile = args[++i];
  }
  const manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(root, 'remote/manifest.json'), 'utf8')));
  // This archived feed protects the release served by the former static-assets deployment.
  const legacyRelease = validateAppRelease(JSON.parse(fs.readFileSync(path.join(root, 'remote/app-release.json'), 'utf8')));
  console.log(`Validated release ${manifest.release} (${manifest.templates.length} templates)`);
  if (args.includes('--validate-only')) return;
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
  let releaseVersion;
  if (args.includes('--apply')) {
    releaseVersion = await checkDeployment(createStore(releaseCredentialsFile), legacyRelease);
    console.log(`Independent release storage verified: ${releaseVersion}`);
    if (!tokenFile) throw Error('Provide --token-file for deployment');
    const stat = fs.lstatSync(tokenFile);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw Error('Token file must be a regular private file (600)');
    env.CLOUDFLARE_API_TOKEN = fs.readFileSync(tokenFile, 'utf8').trim();
    const zone = await fetch('https://api.cloudflare.com/client/v4/zones/75d29191c520e6c19d12242b4faeb7bd', { headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, signal: AbortSignal.timeout(10000) });
    const data = await zone.json();
    if (!zone.ok || data.result?.name !== 'beiapi.cn' || data.result?.account?.id !== '4e528d4c6e70aee6dd9fec89af0e0522') throw Error('Zone/account verification failed');
  }
  if (args.includes('--apply')) {
    const headers = { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` };
    const response = await fetch('https://api.cloudflare.com/client/v4/zones/75d29191c520e6c19d12242b4faeb7bd/workers/routes', { headers, signal: AbortSignal.timeout(10000) });
    const body = await response.json();
    if (!response.ok || !body.success) throw Error('Worker route verification failed; token needs Workers Routes Read/Edit');
    const existing = body.result.filter((r) => r.pattern === 'codexbei.beiapi.cn/*');
    if (existing.length !== 1 || existing[0].script !== 'codexbei-config') throw Error('Expected CodexBei route is missing or belongs to another Worker');
  }

  const command = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
  let temporary;
  let configArgs = [];
  if (args.includes('--apply')) {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8'));
    if (config.name !== 'codexbei-config' || config.account_id !== '4e528d4c6e70aee6dd9fec89af0e0522') throw Error('Unexpected Worker target');
    if (publishRoutes) {
      const response = await fetch('https://api.cloudflare.com/client/v4/zones/d85a65dffcd63432b251752425828525/workers/routes', { headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, signal: AbortSignal.timeout(10000) });
      const body = await response.json();
      if (!response.ok || !body.success) throw Error('xiaobeiapi.com route verification failed; token needs Workers Routes Read/Edit for both zones');
      for (const { pattern } of config.routes.filter(route => route.zone_name === 'xiaobeiapi.com')) {
        if (body.result.some(route => route.pattern === pattern && route.script !== config.name)) throw Error(`Worker route already assigned: ${pattern}`);
      }
    } else {
      delete config.routes;
    }
    fs.mkdirSync(path.join(root, '.wrangler'), { recursive: true });
    temporary = fs.mkdtempSync(path.join(root, '.wrangler/deploy-'));
    const file = path.join(temporary, 'wrangler.json');
    fs.writeFileSync(file, JSON.stringify({ ...config, ...(args.includes('--preserve-triggers') ? { triggers: undefined } : {}), main: path.resolve(root, config.main),
      $schema: path.join(root, 'node_modules/wrangler/config-schema.json') }));
    configArgs = ['--config', file];
  }
  let result;
  try {
    result = spawnSync(process.execPath, [command, 'deploy', ...configArgs, ...(args.includes('--apply') ? [] : ['--dry-run', '--outdir', 'dist/worker'])], { cwd: root, env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  } finally { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  process.stdout.write(env.CLOUDFLARE_API_TOKEN ? output.split(env.CLOUDFLARE_API_TOKEN).join('[redacted]') : output);
  if (result.status !== 0) throw Error('Worker deployment/validation failed');
  if (args.includes('--apply')) {
    const request = { targets: [{ kind: 'cli', runtimeVersion: '0.153.4' }] };
    const expected = resolveResponse(manifest, request);
    const endpoints = publishRoutes ? [origin, 'https://codexbei.xiaobeiapi.com'] : [origin];
    await Promise.all(endpoints.map(async endpoint => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000));
        try {
          const response = await fetch(`${endpoint}/config/v1/resolve`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(10000),
          });
          const actual = await response.json();
          if (response.status !== (expected.template ? 200 : 404) || JSON.stringify(actual) !== JSON.stringify(expected)) continue;
          if (endpoint !== origin) {
            const updateResponse = await fetch(`${endpoint}/updates/v1/darwin/aarch64/0.0.0`, {
              redirect: 'error', signal: AbortSignal.timeout(10000),
            });
            const update = await updateResponse.json();
            if (!updateResponse.ok || update.version !== releaseVersion || !update.signature) continue;
          }
          console.log(`${endpoint} verified: template release ${manifest.release}`);
          return;
        } catch { /* Allow edge deployment propagation within this bounded verification window. */ }
      }
      throw Error(`Worker uploaded; public HTTPS verification failed for ${endpoint}`);
    }));
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
