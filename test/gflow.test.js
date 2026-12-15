import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { connectToStudioPage, isCdpAlive, launchManagedChrome } from '../src/browser.js';
import { getPaths, loadConfig, saveConfig, setConfigKey, validateCdpPort, writeJsonAtomic } from '../src/config.js';
import { createHumanizer } from '../src/humanizer.js';
import { loadCachedModels, saveCachedModels } from '../src/models.js';
import { deletePreset, getPreset, savePreset } from '../src/presets.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'gflow.js');

let tmpHome;

function runGflow(args, { expectFail = false, home = tmpHome } = {}) {
  const env = { ...process.env, GFLOW_HOME: home, NO_COLOR: '1' };
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    if (!expectFail) {
      throw new Error(
        `gflow ${args.join(' ')} failed (code ${err.status}):\nSTDOUT: ${err.stdout}\nSTDERR: ${err.stderr}`
      );
    }
    return {
      code: err.status,
      stdout: err.stdout || '',
      stderr: err.stderr || ''
    };
  }
}

function runGflowAsync(args, { home = tmpHome } = {}) {
  const env = { ...process.env, GFLOW_HOME: home, NO_COLOR: '1' };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || ''
        });
      }
    );
  });
}

describe('gflow CLI end-to-end', () => {
  before(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-test-'));
  });

  after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('lists models in JSON format including free image and credit video models', () => {
    const res = runGflow(['models', '--json']);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    const imgModel = data.models.find((m) => m.id === 'nano-banana');
    const vidModel = data.models.find((m) => m.id === 'veo-3.1-lite');
    assert.ok(imgModel);
    assert.equal(imgModel.baseCredits, 0);
    assert.ok(vidModel);
    assert.ok(vidModel.baseCredits > 0);
  });

  it('runs doctor and detects Node + SQLite catalog', () => {
    const res = runGflow(['doctor', '--json']);
    const data = JSON.parse(res.stdout);
    assert.equal(data.report.catalogOk, true);
    assert.ok(data.report.nodeVersion.startsWith('v'));
  });

  it('generates 2 free 4:3 images with unique sequential IDs and saves metadata', () => {
    const res = runGflow([
      'image',
      '-p', 'Cyberpunk Istanbul tram in rain, neon reflections',
      '-a', '4:3',
      '-n', '2',
      '--project', 'istanbul',
      '--tag', 'neon,rain',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.creditsSpent, 0);
    assert.equal(data.assets.length, 2);
    assert.equal(data.assets[0].id, 'img_0001');
    assert.equal(data.assets[1].id, 'img_0002');
    assert.equal(data.assets[0].aspectRatio, '4:3');
    assert.equal(data.assets[0].project, 'istanbul');
    assert.ok(fs.existsSync(data.assets[0].filePath));
    assert.ok(data.assets[0].sha256);
  });

  it('blocks paid image quality (4k) without --confirm-credits', () => {
    const res = runGflow(
      ['image', '-p', 'Ultra crisp product photo', '-q', '4k', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(res.code, 2);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.code, 'CONFIRMATION_REQUIRED');
    assert.ok(data.plan.estimatedCredits > 0);
  });

  it('strictly blocks video generation without --confirm-credits and reports exact credit estimate', () => {
    const res = runGflow(
      ['video', '-p', 'Slow drone shot over Cappadocia balloons', '-m', 'veo-3.1-lite', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(res.code, 2);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.code, 'CONFIRMATION_REQUIRED');
    assert.equal(data.plan.estimatedCredits, 10);
    assert.equal(data.plan.currentBalance, 1000);
  });

  it('allows video generation when --confirm-credits is explicitly provided', () => {
    const res = runGflow([
      'video',
      '-p', 'Slow drone shot over Cappadocia balloons',
      '-m', 'veo-3.1-lite',
      '-a', '16:9',
      '--project', 'travel',
      '--confirm-credits',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.creditsSpent, 10);
    assert.equal(data.assets[0].id, 'vid_0001');
    assert.ok(fs.existsSync(data.assets[0].filePath));
  });

  it('remixes an existing image ID and tracks parent-child lineage', () => {
    const res = runGflow([
      'remix', 'img_0001',
      '--append-prompt', 'golden hour sunset',
      '-a', '16:9',
      '--use-as-ref',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.assets[0].id, 'img_0003');
    assert.equal(data.assets[0].parentId, 'img_0001');
    assert.match(data.assets[0].prompt, /golden hour sunset/);

    const show = JSON.parse(runGflow(['show', 'img_0001', '--json']).stdout);
    assert.equal(show.children.length, 1);
    assert.equal(show.children[0].id, 'img_0003');
  });

  it('animates an image ID into video with credit guard enforced', () => {
    const blocked = runGflow(
      ['animate', 'img_0001', '-p', 'Gentle rain falling, tram moving forward', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(blocked.code, 2);

    const ok = runGflow([
      'animate', 'img_0001',
      '-p', 'Gentle rain falling, tram moving forward',
      '--confirm-credits',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(ok.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.assets[0].id, 'vid_0002');
    assert.equal(data.assets[0].parentId, 'img_0001');
  });

  it('searches, tags, lists, exports, computes stats, and deletes assets cleanly', () => {
    const search = JSON.parse(runGflow(['search', 'Cappadocia', '--json']).stdout);
    assert.equal(search.count, 1);
    assert.equal(search.assets[0].id, 'vid_0001');

    const tagged = JSON.parse(
      runGflow(['tag', 'img_0001', '--add', 'hero,v2', '--note', 'Kapak seçimi', '--favorite', '--json']).stdout
    );
    assert.equal(tagged.asset.favorite, true);
    assert.ok(tagged.asset.tags.includes('hero'));
    assert.equal(tagged.asset.notes, 'Kapak seçimi');

    const exportDir = path.join(tmpHome, 'exported');
    const exp = JSON.parse(runGflow(['export', '-o', exportDir, '--favorites', '--json']).stdout);
    assert.equal(exp.count, 1);
    assert.ok(fs.existsSync(exp.manifestPath));

    const stats = JSON.parse(runGflow(['stats', '--json']).stdout);
    assert.equal(stats.stats.totalImages, 3);
    assert.equal(stats.stats.totalVideos, 2);
    assert.equal(stats.stats.totalCreditsSpent, 20);

    const del = JSON.parse(runGflow(['delete', 'img_0002', '--delete-file', '--json']).stdout);
    assert.equal(del.deleted, true);
    assert.equal(del.fileDeleted, true);
  });

  it('updates and reads config values', () => {
    const set = JSON.parse(runGflow(['config', 'set', 'defaultImageAspect', '4:3', '--json']).stdout);
    assert.equal(set.value, '4:3');
    const show = JSON.parse(runGflow(['config', 'show', '--json']).stdout);
    assert.equal(show.config.defaultImageAspect, '4:3');
    assert.equal(show.config.headless, true);
    assert.equal(show.config.keepBrowserAlive, false);
    assert.equal(show.config.defaultAgentMode, false);
    assert.equal(show.config.autoPruneEnabled, false);
  });

  it('enforces default headless + agentMode=false, overrides with flags, and prunes only unmoved expired files', () => {
    // 1) Varsayılan: headless=true, agentMode=false
    const defPlan = JSON.parse(
      runGflow(['image', '-p', 'Test defaults', '--dry-run', '--mock', '--json']).stdout
    );
    assert.equal(defPlan.plan.headless, true);
    assert.equal(defPlan.plan.agentMode, false);

    // 2) Override: --headed --agent-mode
    const overPlan = JSON.parse(
      runGflow(['image', '-p', 'Test overrides', '--headed', '--agent-mode', '--dry-run', '--mock', '--json']).stdout
    );
    assert.equal(overPlan.plan.headless, false);
    assert.equal(overPlan.plan.agentMode, true);

    // 3) TTL + prune: iki dosya üret (1sn TTL), birini başka yere taşı, prune sadece taşınmayanı silmeli
    const gen = JSON.parse(
      runGflow(['image', '-p', 'Expiring temp image', '-n', '2', '--ttl', '0s', '--mock', '--json']).stdout
    );
    const movedAsset = gen.assets[0];
    const stayedAsset = gen.assets[1];

    const movedDest = path.join(tmpHome, 'moved-away.png');
    fs.renameSync(movedAsset.filePath, movedDest);

    const pruned = JSON.parse(runGflow(['prune', '--json']).stdout);
    assert.equal(pruned.deletedCount, 1);
    assert.equal(pruned.deleted[0].id, stayedAsset.id);
    assert.equal(pruned.skippedMovedCount, 1);
    assert.equal(fs.existsSync(stayedAsset.filePath), false);
    assert.equal(fs.existsSync(movedDest), true);
  });

  it('exposes machine-readable agent schema and supports local file + catalog ID reference uploads', () => {
    const schema = JSON.parse(runGflow(['schema']).stdout);
    assert.equal(schema.ok, true);
    assert.equal(schema.tool, 'gflow');
    assert.equal(schema.exitCodes.CONFIRMATION_REQUIRED, 2);
    assert.ok(schema.commands.length >= 5);
    assert.ok(schema.referenceUploads.supportedFlags.includes('--ref <pathOrId...>'));

    const md = runGflow(['schema', '--markdown']).stdout;
    assert.match(md, /# gflow Agent Quick Reference/);

    // Yerel dosya + mevcut img_0001 ID birlikte referans olarak verilebilmeli
    const localRef = path.join(tmpHome, 'local-ref.png');
    fs.writeFileSync(localRef, Buffer.from('89504e470d0a1a0a', 'hex'));

    const gen = JSON.parse(
      runGflow([
        'image',
        '-p', 'Combine style from both references',
        '--ref', `${localRef},img_0001`,
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(gen.ok, true);
    assert.ok(gen.assets[0].refIds.includes('img_0001'));
  });

  it('supports builtin & custom presets, --prompt-file, --dedupe cache, --write-meta, and copy', () => {
    const presets = JSON.parse(runGflow(['preset', 'list', '--json']).stdout);
    assert.ok(presets.presets.some((p) => p.name === 'character-sheet'));

    const saved = JSON.parse(
      runGflow([
        'preset', 'save', 'brand-test',
        '-m', 'nano-banana-pro',
        '-a', '1:1',
        '-q', 'high',
        '--suffix', 'obsidian minimalism',
        '--json'
      ]).stdout
    );
    assert.equal(saved.preset.name, 'brand-test');

    const promptFile = path.join(tmpHome, 'long-prompt.txt');
    fs.writeFileSync(promptFile, 'Sleek titanium smartwatch on dark stone', 'utf8');

    const first = JSON.parse(
      runGflow([
        'image',
        '--prompt-file', promptFile,
        '--preset', 'brand-test',
        '--write-meta',
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(first.ok, true);
    assert.match(first.assets[0].prompt, /obsidian minimalism/);
    assert.ok(fs.existsSync(`${first.assets[0].filePath}.meta.json`));

    // Aynı prompt+preset ile --dedupe cache hit dönmeli (0 yeni dosya)
    const cached = JSON.parse(
      runGflow([
        'image',
        '--prompt-file', promptFile,
        '--preset', 'brand-test',
        '--dedupe',
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(cached.ok, true);
    assert.equal(cached.cacheHit, true);
    assert.equal(cached.assets[0].id, first.assets[0].id);

    // copy komutu
    const copyDest = path.join(tmpHome, 'copied-watch.png');
    const copied = JSON.parse(runGflow(['copy', first.assets[0].id, copyDest, '--json']).stdout);
    assert.equal(copied.ok, true);
    assert.ok(fs.existsSync(copyDest));

    const delPreset = JSON.parse(runGflow(['preset', 'delete', 'brand-test', '--json']).stdout);
    assert.equal(delPreset.ok, true);
  });

  it('runs batch manifest with dry-run, credit guard, and --resume lock file', () => {
    const manifestPath = path.join(tmpHome, 'campaign.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        defaults: { project: 'q4', model: 'nano-banana', aspect: '16:9' },
        jobs: [
          { key: 'banner-1', prompt: 'Minimalist SaaS hero banner, blue glow' },
          { key: 'banner-2', prompt: 'Clean dark dashboard preview', preset: 'ui-icon' }
        ]
      }),
      'utf8'
    );

    const dry = JSON.parse(runGflow(['batch', manifestPath, '--dry-run', '--mock', '--json']).stdout);
    assert.equal(dry.ok, true);
    assert.equal(dry.totalJobs, 2);
    assert.equal(dry.totalEstimatedCredits, 0);

    const run1 = JSON.parse(runGflow(['batch', manifestPath, '--mock', '--json']).stdout);
    assert.equal(run1.ok, true);
    assert.equal(run1.completed, 2);
    assert.ok(fs.existsSync(`${manifestPath}.lock.json`));

    // --resume tüm tamamlananları atlamalı
    const run2 = JSON.parse(runGflow(['batch', manifestPath, '--resume', '--mock', '--json']).stdout);
    assert.equal(run2.ok, true);
    assert.equal(run2.completed, 0);
    assert.equal(run2.skipped, 2);
  });

  it('uses randomized per-run seed for humanized Bezier mouse paths and supports --human-seed / --no-humanize', () => {
    // 1) Aynı seed deterministik olarak aynı persona ve Bézier yolunu üretir
    const h1 = createHumanizer({ seed: 123456 });
    const h2 = createHumanizer({ seed: 123456 });
    assert.deepEqual(h1.persona, h2.persona);
    assert.deepEqual(
      h1.generateMousePath({ x: 100, y: 100 }, { x: 650, y: 420 }),
      h2.generateMousePath({ x: 100, y: 100 }, { x: 650, y: 420 })
    );

    // 2) Farklı seed farklı yol üretir
    const h3 = createHumanizer({ seed: 987654 });
    const p1 = h1.generateMousePath({ x: 100, y: 100 }, { x: 650, y: 420 });
    const p3 = h3.generateMousePath({ x: 100, y: 100 }, { x: 650, y: 420 });
    assert.ok(p1.length >= 10);
    assert.notDeepEqual(p1, p3);

    // 3) CLI her çalışmada rastgele yeni seed seçer
    const a = JSON.parse(runGflow(['image', '-p', 'Humanizer run A', '--mock', '--json']).stdout);
    const b = JSON.parse(runGflow(['image', '-p', 'Humanizer run B', '--mock', '--json']).stdout);
    assert.equal(a.humanize, true);
    assert.equal(typeof a.humanSeed, 'number');
    assert.equal(typeof b.humanSeed, 'number');
    assert.notEqual(a.humanSeed, b.humanSeed);

    // 4) --human-seed sabitleme ve --no-humanize kapatma
    const pinned = JSON.parse(
      runGflow(['image', '-p', 'Humanizer pinned', '--human-seed', '424242', '--mock', '--json']).stdout
    );
    assert.equal(pinned.humanize, true);
    assert.equal(pinned.humanSeed, 424242);

    const disabled = JSON.parse(
      runGflow(['image', '-p', 'Humanizer off', '--no-humanize', '--mock', '--json']).stdout
    );
    assert.equal(disabled.humanize, false);
  });

  it('supports Flow Music Studio: Lyria models, free music, lyria-3-pro credit guard, remix, mixed batch & stats', () => {
    // 1) Müzik modelleri listelenmeli
    const musModels = JSON.parse(runGflow(['models', '-t', 'music', '--json']).stdout);
    assert.ok(musModels.models.some((m) => m.id === 'lyria-3.5' && m.baseCredits === 0));
    assert.ok(musModels.models.some((m) => m.id === 'lyria-3-clip' && m.baseCredits === 0));
    assert.ok(musModels.models.some((m) => m.id === 'lyria-3-pro' && m.baseCredits > 0));

    // 2) Ücretsiz müzik üretimi (lofi-beats + instrumental + lyrics)
    const m1 = JSON.parse(
      runGflow([
        'music',
        '-p', 'Late night coding session beat',
        '--preset', 'lofi-beats',
        '--instrumental',
        '--lyrics', 'Instrumental vibe',
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(m1.ok, true);
    assert.equal(m1.creditsSpent, 0);
    assert.match(m1.assets[0].id, /^mus_\d+/);
    assert.equal(m1.assets[0].instrumental, true);
    assert.equal(m1.assets[0].lyrics, 'Instrumental vibe');
    assert.ok(fs.existsSync(m1.assets[0].filePath));

    // 3) lyria-3-pro kredi kilidi (--confirm-credits olmadan exit code 2)
    const blocked = runGflow(
      ['music', '-p', 'Epic orchestra finale', '-m', 'lyria-3-pro', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(blocked.code, 2);
    const blockedJson = JSON.parse(blocked.stdout);
    assert.equal(blockedJson.code, 'CONFIRMATION_REQUIRED');

    const paid = JSON.parse(
      runGflow([
        'music',
        '-p', 'Epic orchestra finale',
        '-m', 'lyria-3-pro',
        '--confirm-credits',
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(paid.ok, true);
    assert.equal(paid.creditsSpent, 5);

    // 4) Müzik ID remix
    const remixed = JSON.parse(
      runGflow(['remix', m1.assets[0].id, '--append-prompt', 'rainy window ambience', '--mock', '--json']).stdout
    );
    assert.equal(remixed.ok, true);
    assert.equal(remixed.assets[0].parentId, m1.assets[0].id);

    // 5) Karma batch (image + music)
    const mixedManifest = path.join(tmpHome, 'mixed-studio.json');
    fs.writeFileSync(
      mixedManifest,
      JSON.stringify({
        jobs: [
          { key: 'cover', type: 'image', prompt: 'Lo-fi anime desk', preset: 'youtube-thumb' },
          { key: 'track', type: 'music', prompt: 'Chill midnight beat', preset: 'lofi-beats', instrumental: true }
        ]
      }),
      'utf8'
    );
    const batchRes = JSON.parse(runGflow(['batch', mixedManifest, '--mock', '--json']).stdout);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.completed, 2);

    // 6) Stats totalMusic sayısını raporlamalı
    const stats = JSON.parse(runGflow(['stats', '--json']).stdout);
    assert.ok(stats.stats.totalMusic >= 4);
  });

  it('includes Nano Banana 3 & 2 Lite and discovers dynamically cached live models', () => {
    const models = JSON.parse(runGflow(['models', '--json']).stdout);
    assert.ok(models.models.some((m) => m.id === 'nano-banana-3'));
    assert.ok(models.models.some((m) => m.id === 'nano-banana-2-lite'));

    // Dinamik önbelleğe yeni bir model yazıldığında CLI onu otomatik tanımalı
    const cacheFile = path.join(tmpHome, 'models-cache.json');
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        syncedAt: new Date().toISOString(),
        models: [{ id: 'nano-banana-99', displayName: 'Nano Banana 99', type: 'image' }]
      }),
      'utf8'
    );

    const withDynamic = JSON.parse(runGflow(['models', '--json']).stdout);
    assert.ok(withDynamic.models.some((m) => m.id === 'nano-banana-99' && m.dynamic === true));

    const gen = JSON.parse(
      runGflow(['image', '-p', 'Dynamic model test', '-m', 'nano-banana-99', '--mock', '--json']).stdout
    );
    assert.equal(gen.ok, true);
    assert.equal(gen.assets[0].model, 'nano-banana-99');
  });

  it('handles concurrent CLI processes against a shared GFLOW_HOME without SQLITE_BUSY or duplicate IDs', async () => {
    const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-concurrent-'));
    try {
      const workerCount = 10;
      const imagesPerWorker = 2;
      const results = await Promise.all(
        Array.from({ length: workerCount }, (_, idx) =>
          runGflowAsync(
            [
              'image',
              '-p', `Concurrent generation run ${idx}`,
              '-n', String(imagesPerWorker),
              '--mock',
              '--json'
            ],
            { home: sharedHome }
          )
        )
      );

      const jobIds = [];
      const assetIds = [];

      for (const [idx, res] of results.entries()) {
        assert.equal(
          res.code,
          0,
          `worker ${idx} failed with code ${res.code}\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
        );
        assert.doesNotMatch(res.stdout + res.stderr, /SQLITE_BUSY|CATALOG_ERROR/);
        const data = JSON.parse(res.stdout);
        assert.equal(data.ok, true);
        assert.match(data.jobId, /^job_\d{4}$/);
        jobIds.push(data.jobId);
        assert.equal(data.assets.length, imagesPerWorker);
        for (const asset of data.assets) {
          assert.match(asset.id, /^img_\d{4}$/);
          assetIds.push(asset.id);
        }
      }

      assert.equal(new Set(jobIds).size, workerCount);
      assert.equal(new Set(assetIds).size, workerCount * imagesPerWorker);

      const statsRes = await runGflowAsync(['stats', '--json'], { home: sharedHome });
      assert.equal(statsRes.code, 0);
      const stats = JSON.parse(statsRes.stdout);
      assert.equal(stats.stats.totalImages, workerCount * imagesPerWorker);
    } finally {
      fs.rmSync(sharedHome, { recursive: true, force: true });
    }
  });
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function createFakeBrowserBinary(dir, name, jsBody) {
  const scriptPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8');
  fs.chmodSync(scriptPath, 0o755);
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  return scriptPath;
}

describe('session state tracking and strict port validation', () => {
  let prevGflowHome;
  let unitHome;

  before(() => {
    prevGflowHome = process.env.GFLOW_HOME;
    unitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-browser-unit-'));
    process.env.GFLOW_HOME = unitHome;
  });

  after(() => {
    if (prevGflowHome === undefined) {
      delete process.env.GFLOW_HOME;
    } else {
      process.env.GFLOW_HOME = prevGflowHome;
    }
    fs.rmSync(unitHome, { recursive: true, force: true });
  });

  it('validates cdpPort strictly across config and browser entry points and removes PowerShell/execFileSync from src/browser.js', async () => {
    // Static guardrail: zero execFileSync or powershell.exe in src/browser.js
    const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'browser.js'), 'utf8');
    assert.equal(browserSrc.includes('execFileSync'), false);
    assert.equal(browserSrc.includes('powershell.exe'), false);

    // getPaths exposes cdpSessionFile
    const paths = getPaths();
    assert.equal(paths.cdpSessionFile, path.join(unitHome, 'cdp-session.json'));

    // validateCdpPort accepts valid integer bounds
    assert.equal(validateCdpPort(1), 1);
    assert.equal(validateCdpPort(9222), 9222);
    assert.equal(validateCdpPort(65535), 65535);

    // validateCdpPort rejects non-integers, out-of-range, and injected strings
    for (const bad of [0, -1, 65536, 9222.5, Number.NaN, Number.POSITIVE_INFINITY, '9222', '9222; calc.exe', null, undefined, {}]) {
      assert.throws(() => validateCdpPort(bad), /cdpPort/i);
    }

    // setConfigKey accepts valid port string and rejects invalid values
    const updated = setConfigKey('cdpPort', '9223');
    assert.equal(updated.cdpPort, 9223);
    for (const bad of ['0', '-5', '70000', '9222.5', '9222; calc.exe', '', true]) {
      assert.throws(() => setConfigKey('cdpPort', bad), /cdpPort/i);
    }

    // isCdpAlive and launchManagedChrome reject invalid ports immediately
    await assert.rejects(() => isCdpAlive('9222; whoami'), /cdpPort/i);
    await assert.rejects(() => isCdpAlive(0), /cdpPort/i);
    await assert.rejects(() => launchManagedChrome({ port: '9222; whoami' }), /cdpPort/i);
    await assert.rejects(() => launchManagedChrome({ port: 70000 }), /cdpPort/i);

    // Corrupt config.json with string-injected cdpPort fails fast in loadConfig and connectToStudioPage
    fs.writeFileSync(paths.configFile, JSON.stringify({ cdpPort: '9222; whoami' }), 'utf8');
    assert.throws(() => loadConfig(), /cdpPort/i);
    await assert.rejects(() => connectToStudioPage({ autoLaunch: false }), /cdpPort/i);

    // CLI also fails fast with malformed cdpPort in config.json
    const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-bad-port-'));
    try {
      fs.writeFileSync(path.join(cliHome, 'config.json'), JSON.stringify({ cdpPort: '9222; calc.exe' }), 'utf8');
      assert.throws(() => {
        execFileSync(process.execPath, [BIN, 'config', 'show', '--json'], {
          env: { ...process.env, GFLOW_HOME: cliHome, NO_COLOR: '1' },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        });
      });
    } finally {
      fs.rmSync(cliHome, { recursive: true, force: true });
    }

    // Restore valid cdpPort via setConfigKey
    setConfigKey('cdpPort', '9222');
    assert.equal(loadConfig().cdpPort, 9222);
  });

  it('tracks session state in cdp-session.json, detects --headless=new via session file, and restarts headed by closing old PID', async () => {
    const port = await getFreePort();
    const fakeBrowser = createFakeBrowserBinary(
      unitHome,
      'fake-cdp-browser',
      `
import http from 'node:http';
const portArg = process.argv.find((a) => a.startsWith('--remote-debugging-port='));
const port = Number(portArg.split('=')[1]);
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'Chrome/130.0.0.0',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
});
`
    );

    saveConfig({ cdpPort: port, chromePath: fakeBrowser, headless: true });
    const { cdpSessionFile } = getPaths();
    let firstPid = null;
    let secondPid = null;

    try {
      // 1) Launch headless browser -> writes cdp-session.json
      const first = await launchManagedChrome({ port, headless: true });
      firstPid = first.pid;
      assert.equal(first.alreadyRunning, false);
      assert.equal(first.headless, true);
      assert.ok(isPidAlive(firstPid));
      assert.ok(fs.existsSync(cdpSessionFile));

      const session1 = JSON.parse(fs.readFileSync(cdpSessionFile, 'utf8'));
      assert.equal(session1.pid, firstPid);
      assert.equal(session1.port, port);
      assert.equal(session1.headless, true);
      assert.equal(session1.executablePath, fakeBrowser);
      assert.ok(typeof session1.startedAt === 'string' && session1.startedAt.length > 0);

      // 2) Re-checking headless returns alreadyRunning=true, headless=true even though User-Agent has no HeadlessChrome
      const reused = await launchManagedChrome({ port, headless: true });
      assert.equal(reused.alreadyRunning, true);
      assert.equal(reused.headless, true);

      // 3) Requesting headed (headless: false) closes the headless PID via fallback and launches a new visible process
      const restarted = await launchManagedChrome({ port, headless: false });
      secondPid = restarted.pid;
      assert.equal(restarted.alreadyRunning, false);
      assert.equal(restarted.headless, false);
      assert.notEqual(secondPid, firstPid);
      assert.equal(isPidAlive(firstPid), false);
      assert.ok(isPidAlive(secondPid));

      const session2 = JSON.parse(fs.readFileSync(cdpSessionFile, 'utf8'));
      assert.equal(session2.pid, secondPid);
      assert.equal(session2.port, port);
      assert.equal(session2.headless, false);
    } finally {
      for (const pid of [firstPid, secondPid]) {
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      fs.rmSync(cdpSessionFile, { force: true });
    }
  });

  it('terminates hanging browser child process on startup timeout (including SIGKILL escalation) and leaves no session file', async () => {
    const port = await getFreePort();
    const pidFile = path.join(unitHome, 'hanging-child.pid');
    const hangBrowser = createFakeBrowserBinary(
      unitHome,
      'hang-cdp-browser',
      `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`
    );

    saveConfig({ cdpPort: port, chromePath: hangBrowser, headless: true });
    const { cdpSessionFile } = getPaths();
    fs.rmSync(cdpSessionFile, { force: true });
    fs.rmSync(pidFile, { force: true });

    await assert.rejects(
      () => launchManagedChrome({ port, headless: true, startupTimeoutMs: 500 }),
      /yanıt vermedi/i
    );

    assert.equal(fs.existsSync(cdpSessionFile), false);
    assert.ok(fs.existsSync(pidFile));
    const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.equal(isPidAlive(spawnedPid), false);
  });

  it('cleans up CDP connection and newly launched browser when connectOverCDP or page.goto throws in connectToStudioPage', async () => {
    const port = await getFreePort();
    const pidFile = path.join(unitHome, 'nav-err-browser.pid');
    const fakeBrowser = createFakeBrowserBinary(
      unitHome,
      'nav-err-browser',
      `
import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const portArg = process.argv.find((a) => a.startsWith('--remote-debugging-port='));
const port = Number(portArg.split('=')[1]);
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      Browser: 'Chrome/130.0.0.0',
      'User-Agent': 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36'
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
});
`
    );

    saveConfig({ cdpPort: port, chromePath: fakeBrowser, headless: true, keepBrowserAlive: false });
    const { cdpSessionFile } = getPaths();

    // Case 1: connectOverCDP throws (fake server has no WS debugger URL)
    fs.rmSync(pidFile, { force: true });
    await assert.rejects(() => connectToStudioPage({ studio: 'flow', autoLaunch: true, headless: true }));
    const pid1 = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.equal(isPidAlive(pid1), false);
    assert.equal(fs.existsSync(cdpSessionFile), false);

    // Case 2: connectOverCDP succeeds but page.goto throws -> closes Playwright browser and terminates spawned process
    fs.rmSync(pidFile, { force: true });
    let browserClosed = false;
    const origConnectOverCDP = chromium.connectOverCDP;
    chromium.connectOverCDP = async () => ({
      contexts: () => [
        {
          pages: () => [],
          newPage: async () => ({
            url: () => 'about:blank',
            goto: async () => {
              throw new Error('Simulated navigation timeout');
            }
          })
        }
      ],
      newBrowserCDPSession: async () => ({
        send: async () => {
          throw new Error('CDP close unavailable');
        }
      }),
      close: async () => {
        browserClosed = true;
      }
    });

    try {
      await assert.rejects(
        () => connectToStudioPage({ studio: 'flow', autoLaunch: true, headless: true }),
        /Simulated navigation timeout/
      );
    } finally {
      chromium.connectOverCDP = origConnectOverCDP;
    }

    assert.equal(browserClosed, true);
    const pid2 = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.equal(isPidAlive(pid2), false);
    assert.equal(fs.existsSync(cdpSessionFile), false);
  });
});

describe('JSON persistence hardening and input validation', () => {
  function withTempHome(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-harden-'));
    const prev = process.env.GFLOW_HOME;
    process.env.GFLOW_HOME = dir;
    try {
      return fn(dir);
    } finally {
      if (prev === undefined) delete process.env.GFLOW_HOME;
      else process.env.GFLOW_HOME = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('preserves malformed and non-object config.json instead of silently resetting it', () => {
    withTempHome((home) => {
      const configFile = path.join(home, 'config.json');
      const malformed = '{ "cdpPort": 9222, broken';
      fs.writeFileSync(configFile, malformed, 'utf8');

      const showRes = runGflow(['config', 'show', '--json'], { expectFail: true, home });
      assert.notEqual(showRes.code, 0);
      const showJson = JSON.parse(showRes.stdout);
      assert.equal(showJson.ok, false);
      assert.equal(fs.readFileSync(configFile, 'utf8'), malformed);

      const setRes = runGflow(['config', 'set', 'headless', 'false', '--json'], { expectFail: true, home });
      assert.notEqual(setRes.code, 0);
      const setJson = JSON.parse(setRes.stdout);
      assert.equal(setJson.ok, false);
      assert.equal(fs.readFileSync(configFile, 'utf8'), malformed);

      const arrayPayload = '["not-an-object"]';
      fs.writeFileSync(configFile, arrayPayload, 'utf8');
      assert.throws(() => loadConfig(), /JSON nesnesi/);
      const arrShowRes = runGflow(['config', 'show', '--json'], { expectFail: true, home });
      assert.notEqual(arrShowRes.code, 0);
      assert.equal(JSON.parse(arrShowRes.stdout).ok, false);
      assert.equal(fs.readFileSync(configFile, 'utf8'), arrayPayload);
    });
  });

  it('preserves malformed and non-object presets.json on list, show, save, and delete', () => {
    withTempHome((home) => {
      const presetsFile = path.join(home, 'presets.json');
      const malformed = '{ "custom": [';
      fs.writeFileSync(presetsFile, malformed, 'utf8');

      for (const args of [
        ['preset', 'list', '--json'],
        ['preset', 'show', 'youtube-thumb', '--json'],
        ['preset', 'save', 'new-preset', '--json'],
        ['preset', 'delete', 'new-preset', '--json']
      ]) {
        const res = runGflow(args, { expectFail: true, home });
        assert.notEqual(res.code, 0);
        assert.equal(JSON.parse(res.stdout).ok, false);
        assert.equal(fs.readFileSync(presetsFile, 'utf8'), malformed);
      }

      const nonObject = '12345';
      fs.writeFileSync(presetsFile, nonObject, 'utf8');
      const listRes = runGflow(['preset', 'list', '--json'], { expectFail: true, home });
      assert.notEqual(listRes.code, 0);
      assert.equal(JSON.parse(listRes.stdout).ok, false);
      const showRes = runGflow(['preset', 'show', 'youtube-thumb', '--json'], { expectFail: true, home });
      assert.notEqual(showRes.code, 0);
      assert.equal(JSON.parse(showRes.stdout).ok, false);
      assert.equal(fs.readFileSync(presetsFile, 'utf8'), nonObject);
    });
  });

  it('creates missing home directory in saveCachedModels and tolerates corrupt models-cache.json', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-missing-home-'));
    const missingHome = path.join(parent, 'nested', 'gflow-home');
    const prev = process.env.GFLOW_HOME;
    process.env.GFLOW_HOME = missingHome;
    try {
      assert.equal(fs.existsSync(missingHome), false);
      const cacheFile = saveCachedModels([
        { id: 'live-model-1', displayName: 'Live Model 1', type: 'image' }
      ]);
      assert.ok(fs.existsSync(cacheFile));
      const loaded = loadCachedModels();
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].id, 'live-model-1');

      fs.writeFileSync(cacheFile, '{corrupt json', 'utf8');
      assert.deepEqual(loadCachedModels(), []);
    } finally {
      if (prev === undefined) delete process.env.GFLOW_HOME;
      else process.env.GFLOW_HOME = prev;
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('handles concurrent JSON writes safely without leftover temp files and cleans up on failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-concurrent-'));
    try {
      const env = { ...process.env, GFLOW_HOME: dir, NO_COLOR: '1' };
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          execFileAsync(
            process.execPath,
            [BIN, 'config', 'set', 'cdpPort', String(9222 + i), '--json'],
            { env, encoding: 'utf8' }
          )
        )
      );

      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      assert.ok(cfg.cdpPort >= 9222 && cfg.cdpPort <= 9229);

      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          execFileAsync(
            process.execPath,
            [BIN, 'preset', 'save', `p-${i}`, '--suffix', `style-${i}`, '--json'],
            { env, encoding: 'utf8' }
          )
        )
      );

      const presets = JSON.parse(fs.readFileSync(path.join(dir, 'presets.json'), 'utf8'));
      assert.equal(typeof presets, 'object');
      assert.ok(Object.keys(presets).length >= 1);

      // Rename failure should throw and leave no temp file behind
      const dirTarget = path.join(dir, 'existing-dir');
      fs.mkdirSync(dirTarget);
      assert.throws(() => writeJsonAtomic(dirTarget, { ok: true }));

      const leftoverTmps = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(leftoverTmps, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects inherited prototype keys in config and preset operations', () => {
    withTempHome((home) => {
      for (const badKey of ['__proto__', 'constructor', 'prototype', 'toString']) {
        assert.throws(() => setConfigKey(badKey, 'x'), /Bilinmeyen ayar anahtarı/);
        assert.equal(getPreset(badKey), null);
        assert.equal(deletePreset(badKey), false);
      }

      for (const reserved of ['__proto__', 'constructor', 'prototype']) {
        assert.throws(() => savePreset(reserved, { model: 'nano-banana' }), /Geçersiz preset adı/);
        const cliSave = runGflow(['preset', 'save', reserved, '--json'], { expectFail: true, home });
        assert.notEqual(cliSave.code, 0);
        assert.equal(JSON.parse(cliSave.stdout).ok, false);
      }

      const cliShow = runGflow(['preset', 'show', 'toString', '--json'], { expectFail: true, home });
      assert.equal(cliShow.code, 4);
      assert.equal(JSON.parse(cliShow.stdout).ok, false);
    });
  });

  it('enforces strict config type validation while preserving nullable and programmatic callers', () => {
    withTempHome((home) => {
      // Numeric validation
      assert.equal(setConfigKey('cdpPort', '9333').cdpPort, 9333);
      assert.equal(setConfigKey('cdpPort', 1).cdpPort, 1);
      assert.equal(setConfigKey('cdpPort', 65535).cdpPort, 65535);
      for (const badPort of ['', '   ', '0', '-1', '65536', '9222.5', 'abc', Infinity, NaN, true]) {
        assert.throws(() => setConfigKey('cdpPort', badPort));
      }

      assert.equal(setConfigKey('autoPruneAfterHours', 48).autoPruneAfterHours, 48);
      for (const badNum of ['', '   ', '0', '-10', 'abc', Infinity, NaN, false]) {
        assert.throws(() => setConfigKey('autoPruneAfterHours', badNum));
      }

      // Boolean validation
      assert.equal(setConfigKey('headless', false).headless, false);
      assert.equal(setConfigKey('headless', true).headless, true);
      assert.equal(setConfigKey('headless', 'FALSE').headless, false);
      assert.equal(setConfigKey('headless', 'True').headless, true);
      assert.equal(setConfigKey('headless', '0').headless, false);
      assert.equal(setConfigKey('headless', '1').headless, true);
      for (const badBool of ['yes', 'no', '2', '', '   ', 1, 0, null]) {
        assert.throws(() => setConfigKey('headless', badBool));
      }

      // Array validation (fallbackUrls & musicFallbackUrls)
      assert.deepEqual(
        setConfigKey('fallbackUrls', ['https://a.example', 'https://b.example']).fallbackUrls,
        ['https://a.example', 'https://b.example']
      );
      assert.deepEqual(
        setConfigKey('fallbackUrls', '["https://c.example","https://d.example"]').fallbackUrls,
        ['https://c.example', 'https://d.example']
      );
      assert.deepEqual(
        setConfigKey('musicFallbackUrls', 'https://m1.example, https://m2.example').musicFallbackUrls,
        ['https://m1.example', 'https://m2.example']
      );
      for (const badArr of ['{"url":"https://a.example"}', '123', 'true', 'null', '"https://a.example"', '[broken', [123], 42, null]) {
        assert.throws(() => setConfigKey('fallbackUrls', badArr));
      }

      // Nullable keys (chromePath, outputDir)
      assert.equal(setConfigKey('chromePath', '/usr/bin/chrome').chromePath, '/usr/bin/chrome');
      assert.equal(setConfigKey('chromePath', 'null').chromePath, null);
      assert.equal(setConfigKey('outputDir', '/tmp/gflow-out').outputDir, '/tmp/gflow-out');
      assert.equal(setConfigKey('outputDir', '').outputDir, null);

      // Programmatic caller via `prune --enable-auto` / `--disable-auto`
      const pruneEnable = JSON.parse(runGflow(['prune', '--enable-auto', '24', '--dry-run', '--json'], { home }).stdout);
      assert.equal(pruneEnable.ok, true);
      assert.equal(pruneEnable.autoPruneEnabled, true);
      assert.equal(pruneEnable.autoPruneAfterHours, 24);

      const pruneDisable = JSON.parse(runGflow(['prune', '--disable-auto', '--dry-run', '--json'], { home }).stdout);
      assert.equal(pruneDisable.ok, true);
      assert.equal(pruneDisable.autoPruneEnabled, false);
    });
  });
});
