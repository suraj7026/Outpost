import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function collectFiles(baseDir, relDir, filter, out = []) {
  const fullDir = join(baseDir, relDir);
  if (!existsSync(fullDir)) return out;
  for (const name of readdirSync(fullDir).sort()) {
    if (name.startsWith('.') || name === '__pycache__' || name === 'node_modules') continue;
    const rel = relDir ? join(relDir, name) : name;
    const info = lstatSync(join(baseDir, rel));
    if (info.isSymbolicLink()) throw new Error(`Release source must not be a symlink: ${rel}`);
    if (info.isDirectory()) collectFiles(baseDir, rel, filter, out);
    else if (filter(rel, name)) out.push(rel);
  }
  return out;
}

function prepareProdNodeModules(sourceRoot, cacheRoot) {
  const pkgPath = join(sourceRoot, 'package.json');
  const lockPath = join(sourceRoot, 'package-lock.json');
  const lockHash = sha256(readFileSync(lockPath)).slice(0, 16);
  const cachedDir = join(cacheRoot, `prod-deps-${lockHash}`);
  const cachedNm = join(cachedDir, 'node_modules');
  if (existsSync(cachedNm)) return cachedNm;

  mkdirSync(cacheRoot, { recursive: true });
  const tempDir = mkdtempSync(join(cacheRoot, `.deps-build-`));
  try {
    writeFileSync(join(tempDir, 'package.json'), readFileSync(pkgPath));
    writeFileSync(join(tempDir, 'package-lock.json'), readFileSync(lockPath));
    execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: tempDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600_000,
    });
    if (!existsSync(join(tempDir, 'node_modules'))) {
      throw new Error('npm ci --omit=dev did not produce node_modules');
    }
    try {
      renameSync(tempDir, cachedDir);
    } catch {
      if (!existsSync(cachedNm)) throw new Error('Could not cache prod node_modules');
      rmSync(tempDir, { recursive: true, force: true });
    }
    return cachedNm;
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function gitShortSha(sourceRoot) {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
  } catch {
    return 'nogit';
  }
}

function bundleBrowser(stage, cacheRoot, pin, playwrightVersion) {
  if (pin?.platform !== 'linux-x64' || pin.playwrightVersion !== playwrightVersion
      || !/^[a-f0-9]{64}$/.test(pin.sha256) || !Number.isSafeInteger(pin.bytes)
      || pin.bytes <= 0 || pin.bytes > 160 * 1024 * 1024
      || !/^https:\/\/cdn\.playwright\.dev\/builds\/cft\//.test(pin.url)) {
    throw new Error('Invalid signed browser artifact pin');
  }
  mkdirSync(cacheRoot, { recursive: true });
  const archive = join(cacheRoot, `browser-${pin.sha256}.zip`);
  const matches = candidate => {
    if (!existsSync(candidate) || lstatSync(candidate).size !== pin.bytes) return false;
    return sha256(readFileSync(candidate)) === pin.sha256;
  };
  if (!matches(archive)) {
    const download = mkdtempSync(join(cacheRoot, '.browser-download-'));
    try {
      const candidate = join(download, 'shell.zip');
      execFileSync('/usr/bin/curl', ['-fsSL', '--max-time', '180', '--max-filesize', String(pin.bytes), '-o', candidate, pin.url], { timeout: 200_000 });
      if (!matches(candidate)) throw new Error('Pinned Chromium artifact checksum mismatch');
      renameSync(candidate, archive);
    } finally {
      rmSync(download, { recursive: true, force: true });
    }
  }
  const target = join(stage, 'browser-runtime');
  mkdirSync(target);
  execFileSync('/usr/bin/unzip', ['-q', archive, '-d', target], { timeout: 60_000 });
  return collectFiles(stage, 'browser-runtime', () => true);
}

/** Build a prebuilt, self-contained server release tarball (compiled JS + prod node_modules). */
export function buildHostRelease({
  outputDir = join(root, 'desktop/src-tauri/resources'),
  sourceRoot = root,
  cacheRoot = join(root, '.outpost/release-deps-cache'),
  includeNodeModules = true,
} = {}) {
  sourceRoot = resolve(sourceRoot);
  outputDir = resolve(outputDir);
  const stage = mkdtempSync(join(tmpdir(), 'outpost-host-release-'));
  const tscBin = join(sourceRoot, 'node_modules/.bin/tsc');
  if (!existsSync(tscBin)) {
    throw new Error(`TypeScript compiler missing at ${tscBin}; run npm ci in repository root first.`);
  }

  const staticFiles = [
    'package.json',
    'package-lock.json',
    'deploy/agent/host-executor.mjs',
    'deploy/environment/chrome-policy.json',
    'deploy/environment/outpost-native-chromium.apparmor',
    'deploy/environment/common.py',
    'deploy/environment/host_install.py',
    'deploy/environment/outpost-ctl.mjs',
    'deploy/environment/release-policy.json',
    'deploy/environment/runtime-pins.json',
  ];

  const skillFiles = collectFiles(
    sourceRoot,
    'skills',
    (rel, name) => !rel.startsWith('skills/system/') && name.endsWith('.md'),
  );

  try {
    // 1. Compile server/**/*.ts (excluding *.test.ts) to clean ESM JS in stage/server.
    const tsconfigPath = join(stage, '.tsconfig.release.json');
    writeFileSync(tsconfigPath, JSON.stringify({
      extends: join(sourceRoot, 'tsconfig.json'),
      compilerOptions: {
        noEmit: false,
        rootDir: join(sourceRoot, 'server'),
        outDir: join(stage, 'server'),
        sourceMap: false,
        declaration: false,
      },
      include: [join(sourceRoot, 'server/**/*.ts')],
      exclude: [join(sourceRoot, 'server/**/*.test.ts')],
    }));
    execFileSync(tscBin, ['-p', tsconfigPath], {
      cwd: sourceRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    rmSync(tsconfigPath, { force: true });

    // 2. Copy static runtime & builtin skill files.
    for (const rel of [...staticFiles, ...skillFiles]) {
      const src = join(sourceRoot, rel);
      if (!existsSync(src)) throw new Error(`Missing required release file: ${rel}`);
      const dst = join(stage, rel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, readFileSync(src));
    }

    const compiledFiles = collectFiles(stage, 'server', (_rel, name) => name.endsWith('.js'));
    const required = [
      'server/main.js',
      'server/pi-worker/main.js',
      'server/gateway/coordinator.js',
      'server/gateway/http.js',
      'server/browser/engine.js',
      'server/browser/worker-entry.js',
      'server/browser/page-stream.js',
      'server/browser/smoke.js',
      'server/scheduler/tools.js',
      'server/artifacts/workspace-review.js',
      'skills/browse-web/SKILL.md',
      'deploy/agent/host-executor.mjs',
      'deploy/environment/outpost-ctl.mjs',
      'deploy/environment/outpost-native-chromium.apparmor',
    ];
    for (const entry of required) {
      if (!existsSync(join(stage, entry))) throw new Error(`Incomplete prebuilt server release: ${entry}`);
    }

    const dependencies = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8')).dependencies;
    const runtimePins = JSON.parse(readFileSync(join(stage, 'deploy/environment/runtime-pins.json'), 'utf8'));
    const browserFiles = bundleBrowser(stage, cacheRoot, runtimePins.browserArtifact, dependencies['playwright-core']);

    // 3. Deterministic content hash from compiled, static, skill, and browser files.
    const hash = createHash('sha256');
    const hashedFiles = [...new Set([...staticFiles, ...skillFiles, ...compiledFiles, ...browserFiles])].sort();
    for (const rel of hashedFiles) {
      hash.update(rel + '\0').update(readFileSync(join(stage, rel)));
    }
    const id = `host-${hash.digest('hex').slice(0, 20)}`;

    const policy = JSON.parse(readFileSync(join(stage, 'deploy/environment/release-policy.json'), 'utf8'));
    if (!Number.isSafeInteger(policy.sequence) || policy.sequence < 1 || policy.compatibility !== 'native-v1') {
      throw new Error('Invalid qualified release policy');
    }
    const manifest = {
      schema: 2,
      id,
      protocolVersion: 2,
      layoutVersion: 1,
      sequence: policy.sequence,
      compatibility: policy.compatibility,
      rollback: true,
      piVersion: dependencies['@earendil-works/pi-coding-agent'],
      extensions: ['pi-ollama-cloud', 'pi-subagents'].map(name => {
        const version = dependencies[name];
        if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
          throw new Error(`Missing exact extension pin: ${name}`);
        }
        return { name, version };
      }),
    };
    const releaseInfo = {
      schema: 2,
      id,
      commit: gitShortSha(sourceRoot),
      builtAt: new Date().toISOString(),
      prebuilt: true,
      manifest,
    };
    writeFileSync(join(stage, 'host-manifest.json'), JSON.stringify(manifest));
    writeFileSync(join(stage, 'release.json'), JSON.stringify(releaseInfo, null, 2) + '\n');

    // 4. Copy cached prod-only node_modules into stage and smoke-test all compiled imports.
    if (includeNodeModules) {
      const prodNm = prepareProdNodeModules(sourceRoot, cacheRoot);
      cpSync(prodNm, join(stage, 'node_modules'), { recursive: true, verbatimSymlinks: true });

      const smokeScript = `
        import { pathToFileURL } from 'node:url';
        import { resolve } from 'node:path';
        const modules = [
          'server/gateway/coordinator.js',
          'server/gateway/http.js',
          'server/environment/updater.js',
          'server/environment/installation.js',
          'server/environment/initialize.js',
          'server/pi-worker/http.js',
          'server/pi-worker/runs.js',
          'server/pi-worker/local.js',
        ];
        for (const rel of modules) {
          await import(pathToFileURL(resolve(process.cwd(), rel)).href);
        }
      `;
      execFileSync(process.execPath, ['--input-type=module', '-e', smokeScript], {
        cwd: stage,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });
    }

    // 5. Pack tarball and write host-release.json.
    mkdirSync(outputDir, { recursive: true });
    const archive = join(outputDir, 'host-release.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', stage, '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      timeout: 180_000,
    });
    const bytes = readFileSync(archive);
    const pins = readFileSync(join(stage, 'deploy/environment/runtime-pins.json'));
    const metadata = {
      schema: 1,
      id,
      commit: releaseInfo.commit,
      builtAt: releaseInfo.builtAt,
      prebuilt: true,
      manifest,
      extensionPolicy: 'native-installed',
      requiredTools: ['automation.list', 'automation.save', 'automation.set_paused'],
      sha256: sha256(bytes),
      size: bytes.length,
      runtimePinsSha256: sha256(pins),
      ...JSON.parse(pins.toString('utf8')),
    };
    writeFileSync(join(outputDir, 'host-release.json'), JSON.stringify(metadata, null, 2) + '\n');
    return metadata;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const metadata = buildHostRelease();
  const mb = (metadata.size / (1024 * 1024)).toFixed(2);
  console.log(`Packaged prebuilt ${metadata.id} (${metadata.commit}): ${mb} MiB → desktop/src-tauri/resources/host-release.tar.gz`);
}
