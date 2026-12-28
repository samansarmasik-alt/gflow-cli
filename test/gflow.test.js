import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { registerAuthCommands } from '../src/commands/auth.js';
import { EXIT_CODES, printError, printTable } from '../src/output.js';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { connectToStudioPage, isCdpAlive, launchManagedChrome } from '../src/browser.js';
import { getPaths, getTypeDefaults, loadConfig, saveConfig, setConfigKey, validateCdpPort, writeJsonAtomic } from '../src/config.js';
import {
  closeDb,
  createJob,
  deleteAsset,
  exportAssets,
  findDuplicateAsset,
  getAsset,
  getDb,
  listAssets,
  pruneExpiredAssets,
  recordAsset,
  searchAssets
} from '../src/catalog.js';
import {
  applySettingsOnPage,
  fillPromptBox,
  runGeneration,
  setAgentMode
} from '../src/flow-driver.js';
import {
  clearInputField,
  createHumanizer,
  getSelectAllShortcut
} from '../src/humanizer.js';
import { estimateCredits, loadCachedModels, saveCachedModels } from '../src/models.js';
import {
  fillLyricsBox,
  runMusicGeneration,
  selectMusicModel,
  toggleInstrumental
} from '../src/music-driver.js';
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

function seedImages({
  prompt = 'Cyberpunk Istanbul tram in rain, neon reflections',
  aspect = '4:3',
  count = 1,
  project = 'istanbul',
  tag = 'neon,rain'
} = {}) {
  const res = runGflow([
    'image',
    '-p', prompt,
    '-a', aspect,
    '-n', String(count),
    '--project', project,
    '--tag', tag,
    '--mock',
    '--json'
  ]);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  return data.assets;
}

function seedVideo({
  prompt = 'Slow drone shot over Cappadocia balloons',
  model = 'veo-3.1-lite',
  aspect = '16:9',
  project = 'travel'
} = {}) {
  const res = runGflow([
    'video',
    '-p', prompt,
    '-m', model,
    '-a', aspect,
    '--project', project,
    '--confirm-credits',
    '--mock',
    '--json'
  ]);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  return data.assets[0];
}

describe('gflow CLI end-to-end', () => {
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-test-'));
  });

  afterEach(() => {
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
    const res = runGflow(['doctor', '--json'], { expectFail: true });
    const data = JSON.parse(res.stdout);
    assert.equal(data.report.catalogOk, true);
    assert.ok(data.report.nodeVersion.startsWith('v'));
    assert.equal(data.ok, data.report.chromeFound && data.report.catalogOk);
    assert.equal(res.code, data.ok ? 0 : EXIT_CODES.ERROR);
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
    const [baseImg] = seedImages();

    const res = runGflow([
      'remix', baseImg.id,
      '--append-prompt', 'golden hour sunset',
      '-a', '16:9',
      '--use-as-ref',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.assets[0].parentId, baseImg.id);
    assert.notEqual(data.assets[0].id, baseImg.id);
    assert.match(data.assets[0].prompt, /golden hour sunset/);

    const show = JSON.parse(runGflow(['show', baseImg.id, '--json']).stdout);
    assert.equal(show.children.length, 1);
    assert.equal(show.children[0].id, data.assets[0].id);
  });

  it('animates an image ID into video with credit guard enforced', () => {
    const [baseImg] = seedImages();

    const blocked = runGflow(
      ['animate', baseImg.id, '-p', 'Gentle rain falling, tram moving forward', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(blocked.code, 2);

    const ok = runGflow([
      'animate', baseImg.id,
      '-p', 'Gentle rain falling, tram moving forward',
      '--confirm-credits',
      '--mock',
      '--json'
    ]);
    const data = JSON.parse(ok.stdout);
    assert.equal(data.ok, true);
    assert.match(data.assets[0].id, /^vid_\d+/);
    assert.equal(data.assets[0].parentId, baseImg.id);
  });

  it('searches, tags, lists, exports, computes stats, and deletes assets cleanly', () => {
    const [img1, img2] = seedImages({ count: 2 });
    const vid1 = seedVideo();

    const search = JSON.parse(runGflow(['search', 'Cappadocia', '--json']).stdout);
    assert.equal(search.count, 1);
    assert.equal(search.assets[0].id, vid1.id);

    const tagged = JSON.parse(
      runGflow(['tag', img1.id, '--add', 'hero,v2', '--note', 'Kapak seçimi', '--favorite', '--json']).stdout
    );
    assert.equal(tagged.asset.favorite, true);
    assert.ok(tagged.asset.tags.includes('hero'));
    assert.equal(tagged.asset.notes, 'Kapak seçimi');

    const listed = JSON.parse(runGflow(['list', '--favorites', '--json']).stdout);
    assert.equal(listed.count, 1);
    assert.equal(listed.assets[0].id, img1.id);

    const exportDir = path.join(tmpHome, 'exported');
    const exp = JSON.parse(runGflow(['export', '-o', exportDir, '--favorites', '--json']).stdout);
    assert.equal(exp.count, 1);
    assert.ok(fs.existsSync(exp.manifestPath));

    const stats = JSON.parse(runGflow(['stats', '--json']).stdout);
    assert.equal(stats.stats.totalImages, 2);
    assert.equal(stats.stats.totalVideos, 1);
    assert.equal(stats.stats.totalCreditsSpent, 10);

    const del = JSON.parse(runGflow(['delete', img2.id, '--delete-file', '--json']).stdout);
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

    // Yerel dosya + mevcut katalog ID birlikte referans olarak verilebilmeli
    const [refImg] = seedImages();
    const localRef = path.join(tmpHome, 'local-ref.png');
    fs.writeFileSync(localRef, Buffer.from('89504e470d0a1a0a', 'hex'));

    const gen = JSON.parse(
      runGflow([
        'image',
        '-p', 'Combine style from both references',
        '--ref', `${localRef},${refImg.id}`,
        '--mock',
        '--json'
      ]).stdout
    );
    assert.equal(gen.ok, true);
    assert.ok(gen.assets[0].refIds.includes(refImg.id));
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

  it('reports mock balance and credit estimates via gflow credits', () => {
    const bal = JSON.parse(runGflow(['credits', '--mock', '--json']).stdout);
    assert.equal(bal.ok, true);
    assert.equal(bal.balance, 1000);
    assert.equal(bal.estimate, null);

    const vidEst = JSON.parse(
      runGflow(['credits', '-t', 'video', '-m', 'veo-3.1-lite', '-q', '1080p', '-n', '2', '--mock', '--json']).stdout
    );
    assert.equal(vidEst.ok, true);
    assert.equal(vidEst.estimate.estimatedTotalCredits, 40);
    assert.equal(vidEst.estimate.requiresConfirmation, true);

    const imgEst = JSON.parse(
      runGflow(['credits', '-t', 'image', '-m', 'nano-banana', '-q', '4k', '--mock', '--json']).stdout
    );
    assert.equal(imgEst.ok, true);
    assert.equal(imgEst.estimate.estimatedTotalCredits, 5);

    const bad = runGflow(
      ['credits', '-t', 'image', '-m', 'nonexistent-model', '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).ok, false);

    const text = runGflow(['credits', '-t', 'video', '-m', 'veo-3.1-lite', '--mock']).stdout;
    assert.match(text, /1000 kredi/);
    assert.match(text, /--confirm-credits/);
  });

  it('rejects invalid batch manifests and blocks paid batch runs without --confirm-credits', () => {
    const missing = runGflow(
      ['batch', path.join(tmpHome, 'missing.json'), '--mock', '--json'],
      { expectFail: true }
    );
    assert.equal(missing.code, 4);

    const badJsonPath = path.join(tmpHome, 'bad.json');
    fs.writeFileSync(badJsonPath, '{not valid json', 'utf8');
    const badJson = runGflow(['batch', badJsonPath, '--mock', '--json'], { expectFail: true });
    assert.equal(badJson.code, 1);

    const emptyPath = path.join(tmpHome, 'empty.json');
    fs.writeFileSync(emptyPath, JSON.stringify({ jobs: [] }), 'utf8');
    const emptyRes = runGflow(['batch', emptyPath, '--mock', '--json'], { expectFail: true });
    assert.equal(emptyRes.code, 1);

    const invalidRowPath = path.join(tmpHome, 'invalid-row.json');
    fs.writeFileSync(
      invalidRowPath,
      JSON.stringify({ jobs: [{ key: 'bad-row', prompt: 'Hello', model: 'does-not-exist' }] }),
      'utf8'
    );
    const invalidRow = runGflow(['batch', invalidRowPath, '--mock', '--json'], { expectFail: true });
    assert.equal(invalidRow.code, 1);
    assert.match(invalidRow.stdout, /bad-row/);

    const paidManifest = path.join(tmpHome, 'paid-batch.json');
    fs.writeFileSync(
      paidManifest,
      JSON.stringify({
        jobs: [{ key: 'clip-1', type: 'video', model: 'veo-3.1-lite', prompt: 'Ocean waves at sunrise' }]
      }),
      'utf8'
    );

    const dryText = runGflow(['batch', paidManifest, '--dry-run', '--mock']).stdout;
    assert.match(dryText, /Batch Dry-Run/);
    assert.match(dryText, /--confirm-credits/);

    const blockedJson = runGflow(['batch', paidManifest, '--mock', '--json'], { expectFail: true });
    assert.equal(blockedJson.code, 2);
    const blockedData = JSON.parse(blockedJson.stdout);
    assert.equal(blockedData.code, 'CONFIRMATION_REQUIRED');
    assert.equal(blockedData.totalEstimatedCredits, 10);

    const blockedText = runGflow(['batch', paidManifest, '--mock'], { expectFail: true });
    assert.equal(blockedText.code, 2);
    assert.match(blockedText.stderr, /--confirm-credits/);
  });

  it('lists catalog assets and returns NOT_FOUND for missing asset IDs', () => {
    const [img] = seedImages({ project: 'showcase', tag: 'cover' });

    const listJson = JSON.parse(runGflow(['list', '--type', 'image', '--project', 'showcase', '--json']).stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 1);
    assert.equal(listJson.assets[0].id, img.id);

    const listText = runGflow(['list']).stdout;
    assert.match(listText, new RegExp(img.id));

    const showMissingJson = runGflow(['show', 'img_9999', '--json'], { expectFail: true });
    assert.equal(showMissingJson.code, 4);
    assert.equal(JSON.parse(showMissingJson.stdout).ok, false);

    const showMissingText = runGflow(['show', 'img_9999'], { expectFail: true });
    assert.equal(showMissingText.code, 4);
    assert.match(showMissingText.stderr, /img_9999/);

    const tagMissing = runGflow(['tag', 'img_9999', '--add', 'test', '--json'], { expectFail: true });
    assert.equal(tagMissing.code, 4);

    const delMissing = runGflow(['delete', 'img_9999', '--json'], { expectFail: true });
    assert.equal(delMissing.code, 4);
  });

  it('checks mock auth status across studios and clears chrome profile on auth logout', () => {
    const flowStatus = JSON.parse(runGflow(['auth', 'status', '--mock', '--json']).stdout);
    assert.equal(flowStatus.ok, true);
    assert.equal(flowStatus.authenticated, true);
    assert.equal(flowStatus.credits, 1000);

    const musicStatus = JSON.parse(runGflow(['auth', 'status', '--studio', 'music', '--mock', '--json']).stdout);
    assert.equal(musicStatus.ok, true);
    assert.equal(musicStatus.authenticated, true);

    const allStatus = JSON.parse(runGflow(['auth', 'status', '--studio', 'all', '--mock', '--json']).stdout);
    assert.equal(allStatus.ok, true);
    assert.equal(allStatus.authenticated, true);
    assert.equal(allStatus.music.authenticated, true);

    const flowText = runGflow(['auth', 'status', '--mock']).stdout;
    assert.match(flowText, /Oturum aktif/);

    const musicText = runGflow(['auth', 'status', '--studio', 'music', '--mock']).stdout;
    assert.match(musicText, /Music Studio oturumu aktif/);

    const profileDir = path.join(tmpHome, 'chrome-profile');
    const cookieFile = path.join(profileDir, 'Cookies');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(cookieFile, 'mock-cookie', 'utf8');

    const logoutJson = JSON.parse(runGflow(['auth', 'logout', '--json']).stdout);
    assert.equal(logoutJson.ok, true);
    assert.equal(logoutJson.clearedProfile, profileDir);
    assert.equal(fs.existsSync(cookieFile), false);

    const logoutText = runGflow(['auth', 'logout']).stdout;
    assert.match(logoutText, /Oturum profili temizlendi/);
  });

  it('matches full generation options, count, deleted rows beyond 5, local refs, and batch in --dedupe', () => {
    // 1) Differing negative prompt, seed, and catalog ref ID must miss; identical options must hit
    const basePrompt = 'Dedupe full option ceramic vase';
    const baseImg = JSON.parse(
      runGflow(['image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1', '--mock', '--json']).stdout
    );
    assert.equal(baseImg.ok, true);

    const negMiss = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--negative', 'blurry, lowres', '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(negMiss.cacheHit, undefined);
    assert.notEqual(negMiss.assets[0].id, baseImg.assets[0].id);

    const negHit = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--negative', 'blurry, lowres', '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(negHit.cacheHit, true);
    assert.equal(negHit.assets[0].id, negMiss.assets[0].id);

    const seedMiss = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--seed', '777', '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(seedMiss.cacheHit, undefined);
    assert.notEqual(seedMiss.assets[0].id, baseImg.assets[0].id);

    const seedHit = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--seed', '777', '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(seedHit.cacheHit, true);
    assert.equal(seedHit.assets[0].id, seedMiss.assets[0].id);

    const refMiss = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--ref', baseImg.assets[0].id, '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(refMiss.cacheHit, undefined);
    assert.notEqual(refMiss.assets[0].id, baseImg.assets[0].id);

    const refHit = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--ref', baseImg.assets[0].id, '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(refHit.cacheHit, true);
    assert.equal(refHit.assets[0].id, refMiss.assets[0].id);

    // Local file ref must bypass cache so it never collides with ref-free assets
    const localRef = path.join(tmpHome, 'dedupe-local-ref.png');
    fs.writeFileSync(localRef, Buffer.from('89504e470d0a1a0a', 'hex'));
    const localRefRun1 = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--ref', localRef, '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(localRefRun1.cacheHit, undefined);
    assert.notEqual(localRefRun1.assets[0].id, baseImg.assets[0].id);

    const localRefRun2 = JSON.parse(
      runGflow([
        'image', '-p', basePrompt, '-m', 'nano-banana', '-a', '1:1',
        '--ref', localRef, '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(localRefRun2.cacheHit, undefined);
    assert.notEqual(localRefRun2.assets[0].id, localRefRun1.assets[0].id);

    // 2) Video duration and --no-audio differentiation
    const vidPrompt = 'Dedupe video ocean waves';
    const vidBase = JSON.parse(
      runGflow([
        'video', '-p', vidPrompt, '-m', 'veo-3.1-lite', '-d', '5',
        '--confirm-credits', '--mock', '--json'
      ]).stdout
    );
    assert.equal(vidBase.ok, true);

    const vidHit = JSON.parse(
      runGflow([
        'video', '-p', vidPrompt, '-m', 'veo-3.1-lite', '-d', '5',
        '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(vidHit.cacheHit, true);
    assert.equal(vidHit.creditsSpent, 0);
    assert.equal(vidHit.assets[0].id, vidBase.assets[0].id);

    const vidDurMiss = JSON.parse(
      runGflow([
        'video', '-p', vidPrompt, '-m', 'veo-3.1-lite', '-d', '8',
        '--dedupe', '--confirm-credits', '--mock', '--json'
      ]).stdout
    );
    assert.equal(vidDurMiss.cacheHit, undefined);
    assert.notEqual(vidDurMiss.assets[0].id, vidBase.assets[0].id);

    const vidNoAudioMiss = JSON.parse(
      runGflow([
        'video', '-p', vidPrompt, '-m', 'veo-3.1-lite', '-d', '5', '--no-audio',
        '--dedupe', '--confirm-credits', '--mock', '--json'
      ]).stdout
    );
    assert.equal(vidNoAudioMiss.cacheHit, undefined);
    assert.notEqual(vidNoAudioMiss.assets[0].id, vidBase.assets[0].id);

    const vidNoAudioHit = JSON.parse(
      runGflow([
        'video', '-p', vidPrompt, '-m', 'veo-3.1-lite', '-d', '5', '--no-audio',
        '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(vidNoAudioHit.cacheHit, true);
    assert.equal(vidNoAudioHit.assets[0].id, vidNoAudioMiss.assets[0].id);

    // 3) Music lyrics and instrumental differentiation
    const musPrompt = 'Dedupe synthwave night drive';
    const musBase = JSON.parse(
      runGflow([
        'music', '-p', musPrompt, '-d', '30', '--lyrics', 'Neon skyline',
        '--mock', '--json'
      ]).stdout
    );
    assert.equal(musBase.ok, true);

    const musLyricsMiss = JSON.parse(
      runGflow([
        'music', '-p', musPrompt, '-d', '30', '--lyrics', 'Midnight highway',
        '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(musLyricsMiss.cacheHit, undefined);
    assert.notEqual(musLyricsMiss.assets[0].id, musBase.assets[0].id);

    const musInstMiss = JSON.parse(
      runGflow([
        'music', '-p', musPrompt, '-d', '30', '--lyrics', 'Neon skyline', '--instrumental',
        '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(musInstMiss.cacheHit, undefined);
    assert.notEqual(musInstMiss.assets[0].id, musBase.assets[0].id);

    const musInstHit = JSON.parse(
      runGflow([
        'music', '-p', musPrompt, '-d', '30', '--lyrics', 'Neon skyline', '--instrumental',
        '--dedupe', '--mock', '--json'
      ]).stdout
    );
    assert.equal(musInstHit.cacheHit, true);
    assert.equal(musInstHit.assets[0].id, musInstMiss.assets[0].id);

    // 4) Multi-item -n hits, human-readable stdout, misses for higher -n, and partial-job misses
    const multiPrompt = 'Dedupe multi count geometric poster';
    const multiGen = JSON.parse(
      runGflow(['image', '-p', multiPrompt, '-n', '2', '--mock', '--json']).stdout
    );
    assert.equal(multiGen.assets.length, 2);

    const multiHit = JSON.parse(
      runGflow(['image', '-p', multiPrompt, '-n', '2', '--dedupe', '--mock', '--json']).stdout
    );
    assert.equal(multiHit.cacheHit, true);
    assert.equal(multiHit.jobId, multiGen.jobId);
    assert.deepEqual(
      multiHit.assets.map((a) => a.id),
      multiGen.assets.map((a) => a.id)
    );

    const multiHuman = runGflow(['image', '-p', multiPrompt, '-n', '2', '--dedupe', '--mock']);
    assert.match(multiHuman.stdout, new RegExp(multiGen.assets[0].id));
    assert.match(multiHuman.stdout, new RegExp(multiGen.assets[1].id));

    const higherCountMiss = JSON.parse(
      runGflow(['image', '-p', multiPrompt, '-n', '3', '--dedupe', '--mock', '--json']).stdout
    );
    assert.equal(higherCountMiss.cacheHit, undefined);
    assert.equal(higherCountMiss.assets.length, 3);

    // Partial job with fewer than requested count remaining on disk must miss
    const partialPrompt = 'Dedupe partial job sunset';
    const partialGen = JSON.parse(
      runGflow(['image', '-p', partialPrompt, '-n', '2', '--mock', '--json']).stdout
    );
    fs.unlinkSync(partialGen.assets[1].filePath);
    const partialMiss = JSON.parse(
      runGflow(['image', '-p', partialPrompt, '-n', '2', '--dedupe', '--mock', '--json']).stdout
    );
    assert.equal(partialMiss.cacheHit, undefined);
    assert.equal(partialMiss.assets.length, 2);
    assert.notEqual(partialMiss.jobId, partialGen.jobId);

    // 5) Scan past >5 deleted recent files to hit an older surviving asset
    const deletedPrompt = 'Dedupe scan past six deleted rows';
    const survivor = JSON.parse(
      runGflow(['image', '-p', deletedPrompt, '--mock', '--json']).stdout
    );
    for (let i = 0; i < 6; i++) {
      const newer = JSON.parse(
        runGflow(['image', '-p', deletedPrompt, '--mock', '--json']).stdout
      );
      fs.unlinkSync(newer.assets[0].filePath);
    }
    const deepHit = JSON.parse(
      runGflow(['image', '-p', deletedPrompt, '--dedupe', '--mock', '--json']).stdout
    );
    assert.equal(deepHit.cacheHit, true);
    assert.equal(deepHit.assets[0].id, survivor.assets[0].id);

    // 6) Batch --dedupe runs including multi-item job
    const dedupeManifest = path.join(tmpHome, 'dedupe-batch.json');
    fs.writeFileSync(
      dedupeManifest,
      JSON.stringify({
        jobs: [
          { key: 'pair', type: 'image', prompt: 'Batch dedupe pair artwork', count: 2, negative: 'text' },
          { key: 'track', type: 'music', prompt: 'Batch dedupe ambient loop', instrumental: true }
        ]
      }),
      'utf8'
    );
    const batch1 = JSON.parse(runGflow(['batch', dedupeManifest, '--dedupe', '--mock', '--json']).stdout);
    assert.equal(batch1.ok, true);
    assert.equal(batch1.results[0].status, 'completed');
    assert.equal(batch1.results[0].assetIds.length, 2);
    assert.equal(batch1.results[1].status, 'completed');

    const batch2 = JSON.parse(runGflow(['batch', dedupeManifest, '--dedupe', '--mock', '--json']).stdout);
    assert.equal(batch2.ok, true);
    assert.equal(batch2.creditsSpent, 0);
    assert.equal(batch2.results[0].status, 'cached');
    assert.deepEqual(batch2.results[0].assetIds, batch1.results[0].assetIds);
    assert.equal(batch2.results[1].status, 'cached');
    assert.deepEqual(batch2.results[1].assetIds, batch1.results[1].assetIds);

    // 7) Legacy rows with NULL ref_ids / lyrics and backward-compatible findDuplicateAsset export
    const legacyPrompt = 'Dedupe legacy null columns test';
    const legacyImg = JSON.parse(
      runGflow(['image', '-p', legacyPrompt, '-m', 'nano-banana', '-a', '1:1', '--mock', '--json']).stdout
    );
    const db = new DatabaseSync(path.join(tmpHome, 'catalog.sqlite'));
    try {
      db.prepare('UPDATE assets SET ref_ids = NULL, lyrics = NULL WHERE id = ?').run(legacyImg.assets[0].id);
    } finally {
      db.close();
    }

    const legacyHit = JSON.parse(
      runGflow(['image', '-p', legacyPrompt, '-m', 'nano-banana', '-a', '1:1', '--dedupe', '--mock', '--json']).stdout
    );
    assert.equal(legacyHit.cacheHit, true);
    assert.equal(legacyHit.assets[0].id, legacyImg.assets[0].id);

    const prevHome = process.env.GFLOW_HOME;
    process.env.GFLOW_HOME = tmpHome;
    try {
      const compat = findDuplicateAsset({
        type: 'image',
        prompt: legacyPrompt,
        model: 'nano-banana',
        aspectRatio: '1:1',
        quality: 'standard'
      });
      assert.ok(compat);
      assert.equal(compat.id, legacyImg.assets[0].id);
    } finally {
      closeDb();
      if (prevHome === undefined) delete process.env.GFLOW_HOME;
      else process.env.GFLOW_HOME = prevHome;
    }

  });

  it('respects --limit 0 and negative limits and escapes LIKE wildcards via CLI', () => {
    seedImages();
    seedVideo();

    const listZero = JSON.parse(runGflow(['list', '--limit', '0', '--json']).stdout);
    assert.equal(listZero.ok, true);
    assert.equal(listZero.count, 0);
    assert.deepEqual(listZero.assets, []);

    const listNeg = JSON.parse(runGflow(['list', '--limit=-1', '--json']).stdout);
    assert.equal(listNeg.ok, true);
    assert.equal(listNeg.count, 0);
    assert.deepEqual(listNeg.assets, []);

    const searchZero = JSON.parse(runGflow(['search', 'Cappadocia', '--limit', '0', '--json']).stdout);
    assert.equal(searchZero.ok, true);
    assert.equal(searchZero.count, 0);
    assert.deepEqual(searchZero.assets, []);

    const searchNeg = JSON.parse(runGflow(['search', 'Cappadocia', '--limit=-1', '--json']).stdout);
    assert.equal(searchNeg.ok, true);
    assert.equal(searchNeg.count, 0);
    assert.deepEqual(searchNeg.assets, []);

    // Literal '%' and '_' must not match unrelated assets
    const wildcardTag = JSON.parse(runGflow(['list', '--tag', '%', '--json']).stdout);
    assert.equal(wildcardTag.count, 0);

    const wildcardSearch = JSON.parse(runGflow(['search', '%', '--json']).stdout);
    assert.equal(wildcardSearch.count, 0);
  });

  it('derives NOT_FOUND JSON error codes and exit code 4 for missing catalog and preset items', () => {
    const cases = [
      ['show', 'nonexistent', '--json'],
      ['tag', 'nonexistent', '--json'],
      ['delete', 'nonexistent', '--json'],
      ['copy', 'nonexistent', path.join(tmpHome, 'missing-out.png'), '--json'],
      ['preset', 'show', 'nonexistent', '--json']
    ];

    for (const args of cases) {
      const res = runGflow(args, { expectFail: true });
      assert.equal(res.code, EXIT_CODES.NOT_FOUND, `Expected exit code 4 for: ${args.join(' ')}`);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, false);
      assert.equal(data.code, 'NOT_FOUND');
      assert.equal(typeof data.error, 'string');
      assert.ok(data.error.length > 0);
    }
  });

  it('catches uncaught catalog and copy errors at top level and emits JSON envelope with exit code 1', () => {
    // 1) SQLite failure on `list --json`: catalog.sqlite is a directory
    const badHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-bad-db-'));
    try {
      fs.mkdirSync(path.join(badHome, 'catalog.sqlite'));
      const listRes = runGflow(['list', '--json'], { expectFail: true, home: badHome });
      assert.equal(listRes.code, EXIT_CODES.ERROR);
      const listData = JSON.parse(listRes.stdout);
      assert.equal(listData.ok, false);
      assert.equal(listData.code, 'ERROR');
      assert.equal(typeof listData.error, 'string');
    } finally {
      fs.rmSync(badHome, { recursive: true, force: true });
    }

    // 2) Filesystem failure on `copy <id> <dest> --json`: parent path is an existing regular file
    const [img] = seedImages();
    const blockingFile = path.join(tmpHome, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'blocker', 'utf8');
    const copyRes = runGflow(
      ['copy', img.id, path.join(blockingFile, 'out.png'), '--json'],
      { expectFail: true }
    );
    assert.equal(copyRes.code, EXIT_CODES.ERROR);
    const copyData = JSON.parse(copyRes.stdout);
    assert.equal(copyData.ok, false);
    assert.equal(copyData.code, 'ERROR');
    assert.equal(typeof copyData.error, 'string');
  });

  it('returns non-zero exit code from doctor in JSON and text modes when catalog is unhealthy', () => {
    const unhealthyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-doctor-bad-'));
    try {
      fs.mkdirSync(path.join(unhealthyHome, 'catalog.sqlite'));

      const jsonRes = runGflow(['doctor', '--json'], { expectFail: true, home: unhealthyHome });
      assert.equal(jsonRes.code, EXIT_CODES.ERROR);
      const data = JSON.parse(jsonRes.stdout);
      assert.equal(data.ok, false);
      assert.equal(data.report.catalogOk, false);

      const textRes = runGflow(['doctor'], { expectFail: true, home: unhealthyHome });
      assert.equal(textRes.code, EXIT_CODES.ERROR);
      assert.match(textRes.stdout, /gflow Doctor/);
    } finally {
      fs.rmSync(unhealthyHome, { recursive: true, force: true });
    }
  });

  it('enforces combined readiness and AUTH_REQUIRED exit code for auth status --studio all', async () => {
    // 1) Mock mode: both Flow and Music Studio authenticated -> ok: true, exit code 0
    const bothOk = runGflow(['auth', 'status', '--studio', 'all', '--mock', '--json']);
    assert.equal(bothOk.code, 0);
    const bothOkData = JSON.parse(bothOk.stdout);
    assert.equal(bothOkData.ok, true);
    assert.equal(bothOkData.music.authenticated, true);

    // 2) Flow authenticated, Music Studio unauthenticated -> ok: false, exitCode 3
    const prevExitCode = process.exitCode;
    const origStdoutWrite = process.stdout.write;
    const captureStatus = async ({ musicResult, args }) => {
      let stdout = '';
      process.exitCode = undefined;
      process.stdout.write = (chunk) => {
        stdout += String(chunk);
        return true;
      };
      try {
        const program = new Command();
        registerAuthCommands(program, {
          getSessionStatus: async () => ({
            authenticated: true,
            email: 'user@example.com',
            credits: 500,
            url: 'https://flow.google.com'
          }),
          getMusicSessionStatus: musicResult
        });
        await program.parseAsync(['node', 'gflow', ...args]);
        return { stdout, exitCode: process.exitCode };
      } finally {
        process.stdout.write = origStdoutWrite;
        process.exitCode = prevExitCode;
      }
    };

    const jsonFail = await captureStatus({
      musicResult: async () => ({
        authenticated: false,
        email: null,
        credits: null,
        url: 'https://www.flowmusic.app',
        studio: 'music'
      }),
      args: ['auth', 'status', '--studio', 'all', '--json']
    });
    assert.equal(jsonFail.exitCode, EXIT_CODES.AUTH_REQUIRED);
    const jsonFailData = JSON.parse(jsonFail.stdout);
    assert.equal(jsonFailData.ok, false);
    assert.equal(jsonFailData.authenticated, true);
    assert.equal(jsonFailData.music.authenticated, false);

    const jsonThrow = await captureStatus({
      musicResult: async () => {
        throw new Error('music studio unreachable');
      },
      args: ['auth', 'status', '--studio', 'all', '--json']
    });
    assert.equal(jsonThrow.exitCode, EXIT_CODES.AUTH_REQUIRED);
    assert.equal(JSON.parse(jsonThrow.stdout).ok, false);

    const textFail = await captureStatus({
      musicResult: async () => ({
        authenticated: false,
        email: null,
        credits: null,
        url: 'https://www.flowmusic.app',
        studio: 'music'
      }),
      args: ['auth', 'status', '--studio', 'all']
    });
    assert.equal(textFail.exitCode, EXIT_CODES.AUTH_REQUIRED);
    assert.match(textFail.stdout, /Music\s*:\s*kapalı/);
  });

  it('preserves explicit printError codes, checks stderr.isTTY for ANSI colors, and formats wide printTable rows safely', () => {
    const prevExitCode = process.exitCode;
    const prevNoColor = process.env.NO_COLOR;
    const origStdoutWrite = process.stdout.write;
    const origStderrWrite = process.stderr.write;
    const origStdoutDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const origStderrDesc = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');

    try {
      // 1) Explicit code preserved, omitted code derived from exitCode
      let out = '';
      process.stdout.write = (chunk) => {
        out += String(chunk);
        return true;
      };
      printError('catalog write failed', { json: true, code: 'CATALOG_ERROR' });
      assert.equal(JSON.parse(out).code, 'CATALOG_ERROR');
      assert.equal(process.exitCode, EXIT_CODES.ERROR);

      out = '';
      printError('browser crashed', { json: true, exitCode: EXIT_CODES.BROWSER_ERROR });
      assert.equal(JSON.parse(out).code, 'BROWSER_ERROR');
      assert.equal(process.exitCode, EXIT_CODES.BROWSER_ERROR);

      // 2) stderr.isTTY controls ANSI styling in printError (not stdout.isTTY)
      delete process.env.NO_COLOR;
      let errOut = '';
      process.stderr.write = (chunk) => {
        errOut += String(chunk);
        return true;
      };

      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
      printError('styled stderr error', { details: { hint: 'try again' } });
      assert.match(errOut, /\x1B\[/);

      errOut = '';
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
      printError('plain stderr error', { details: { hint: 'try again' } });
      assert.doesNotMatch(errOut, /\x1B\[/);

      // 3) printTable handles rows wider than headers without throwing RangeError
      out = '';
      process.env.NO_COLOR = '1';
      assert.doesNotThrow(() => {
        printTable(
          ['ID', 'Name'],
          [
            ['img_0001', 'Alpha', 'extra-cell-1', 'extra-cell-2'],
            ['img_0002', 'Beta']
          ]
        );
      });
      assert.match(out, /img_0001/);
      assert.match(out, /extra-cell-1/);
      assert.match(out, /extra-cell-2/);
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
      process.exitCode = prevExitCode;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      if (origStdoutDesc) Object.defineProperty(process.stdout, 'isTTY', origStdoutDesc);
      else delete process.stdout.isTTY;
      if (origStderrDesc) Object.defineProperty(process.stderr, 'isTTY', origStderrDesc);
      else delete process.stderr.isTTY;
    }
  });

  it('emits a single valid JSON error object for all batch dry-run validation failures and preserves direct command errors', () => {
    const cases = [
      {
        name: 'invalid model',
        job: { key: 'bad-model', prompt: 'Test prompt', model: 'nonexistent-model' },
        match: /nonexistent-model/
      },
      {
        name: 'invalid aspect',
        job: { key: 'bad-aspect', prompt: 'Test prompt', aspect: '99:99' },
        match: /99:99/
      },
      {
        name: 'invalid quality',
        job: { key: 'bad-quality', prompt: 'Test prompt', quality: '8k-ultra' },
        match: /8k-ultra/
      },
      {
        name: 'invalid count',
        job: { key: 'bad-count', prompt: 'Test prompt', count: 99 },
        match: /--count/
      },
      {
        name: 'invalid video duration',
        job: { key: 'bad-vid-dur', type: 'video', prompt: 'Test video', duration: 999 },
        match: /--duration/
      },
      {
        name: 'invalid music duration',
        job: { key: 'bad-mus-dur', type: 'music', prompt: 'Test music', duration: 2 },
        match: /--duration/
      },
      {
        name: 'missing ref',
        job: { key: 'bad-ref', prompt: 'Test ref', ref: path.join(tmpHome, 'does-not-exist.png') },
        match: /does-not-exist\.png/
      },
      {
        name: 'invalid ttl',
        job: { key: 'bad-ttl', prompt: 'Test ttl', ttl: 'not-a-duration' },
        match: /not-a-duration/
      }
    ];

    for (const tc of cases) {
      const manifestPath = path.join(tmpHome, `invalid-${tc.job.key}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify({ jobs: [tc.job] }), 'utf8');
      const res = runGflow(['batch', manifestPath, '--dry-run', '--mock', '--json'], { expectFail: true });
      assert.notEqual(res.code, 0, `${tc.name} should exit non-zero`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false, `${tc.name} should return ok: false`);
      assert.match(parsed.error, new RegExp(tc.job.key), `${tc.name} should mention failing key`);
      assert.match(parsed.error, tc.match, `${tc.name} should include specific validation reason`);
    }

    // Direct non-silent command validation behavior remains unchanged
    const directRes = runGflow(
      ['image', '-p', 'Direct bad model', '-m', 'nonexistent-model', '--mock', '--json'],
      { expectFail: true }
    );
    assert.notEqual(directRes.code, 0);
    const directJson = JSON.parse(directRes.stdout);
    assert.equal(directJson.ok, false);
    assert.match(directJson.error, /nonexistent-model/);
  });

  it('fails closed on corrupt or non-object .lock.json during --resume and writes lock files atomically', () => {
    const manifestPath = path.join(tmpHome, 'lock-hardening.json');
    const lockPath = `${manifestPath}.lock.json`;
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        jobs: [{ key: 'lock-job-1', prompt: 'Atomic lock test image' }]
      }),
      'utf8'
    );

    const beforeStats = JSON.parse(runGflow(['stats', '--json']).stdout).stats;

    for (const badContent of ['{"lock-job-1": {"ok": tru', '[]', 'null', '"corrupt"']) {
      fs.writeFileSync(lockPath, badContent, 'utf8');
      const res = runGflow(['batch', manifestPath, '--resume', '--mock', '--json'], { expectFail: true });
      assert.notEqual(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.ok(parsed.error.includes(lockPath), 'error should report lock file path');

      const afterFailStats = JSON.parse(runGflow(['stats', '--json']).stdout).stats;
      assert.equal(afterFailStats.totalImages, beforeStats.totalImages, 'zero jobs should execute on corrupt lock');
    }

    fs.unlinkSync(lockPath);
    const runRes = JSON.parse(runGflow(['batch', manifestPath, '--mock', '--json']).stdout);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.completed, 1);
    assert.ok(fs.existsSync(lockPath));
    assert.equal(fs.existsSync(`${lockPath}.tmp`), false, 'no leftover .tmp file after atomic write');
    const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(lockData['lock-job-1'].ok, true);
  });

  it('rejects unknown manifest entry.type and duplicate keys during batch pre-validation', () => {
    const beforeStats = JSON.parse(runGflow(['stats', '--json']).stdout).stats;

    const badTypeManifest = path.join(tmpHome, 'bad-type.json');
    fs.writeFileSync(
      badTypeManifest,
      JSON.stringify({
        jobs: [{ key: 'bad-type-row', type: 'audio', prompt: 'Should be rejected' }]
      }),
      'utf8'
    );
    const badTypeRes = runGflow(['batch', badTypeManifest, '--mock', '--json'], { expectFail: true });
    assert.notEqual(badTypeRes.code, 0);
    const badTypeJson = JSON.parse(badTypeRes.stdout);
    assert.equal(badTypeJson.ok, false);
    assert.match(badTypeJson.error, /bad-type-row/);
    assert.match(badTypeJson.error, /audio/);

    const dupKeyManifest = path.join(tmpHome, 'dup-key.json');
    fs.writeFileSync(
      dupKeyManifest,
      JSON.stringify({
        jobs: [
          { key: 'dup-row', prompt: 'First row' },
          { id: 'dup-row', prompt: 'Second row with colliding key' }
        ]
      }),
      'utf8'
    );
    const dupKeyRes = runGflow(['batch', dupKeyManifest, '--mock', '--json'], { expectFail: true });
    assert.notEqual(dupKeyRes.code, 0);
    const dupKeyJson = JSON.parse(dupKeyRes.stdout);
    assert.equal(dupKeyJson.ok, false);
    assert.match(dupKeyJson.error, /dup-row/);

    const afterStats = JSON.parse(runGflow(['stats', '--json']).stdout).stats;
    assert.equal(afterStats.totalImages, beforeStats.totalImages, 'no jobs executed on invalid manifest');
  });

  it('forwards audio, seed, humanize, humanSeed/human_seed, and visible in batch dry-run and execution', () => {
    const manifestPath = path.join(tmpHome, 'advanced-options.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        jobs: [
          {
            key: 'adv-img',
            type: 'image',
            prompt: 'Advanced image options test',
            seed: 'seed-1234',
            humanize: false,
            humanSeed: 777111,
            visible: true
          },
          {
            key: 'adv-vid',
            type: 'video',
            prompt: 'Advanced video options test',
            model: 'veo-3.1-lite',
            audio: false,
            human_seed: 888222,
            visible: true
          }
        ]
      }),
      'utf8'
    );

    const dry = JSON.parse(runGflow(['batch', manifestPath, '--dry-run', '--mock', '--json']).stdout);
    assert.equal(dry.ok, true);
    const imgPlan = dry.plans.find((p) => p.key === 'adv-img').plan;
    const vidPlan = dry.plans.find((p) => p.key === 'adv-vid').plan;
    assert.equal(imgPlan.headless, false);
    assert.equal(imgPlan.humanize, false);
    assert.equal(imgPlan.humanSeed, 777111);
    assert.equal(vidPlan.audio, false);
    assert.equal(vidPlan.headless, false);
    assert.equal(vidPlan.humanSeed, 888222);

    const execRes = JSON.parse(
      runGflow(['batch', manifestPath, '--confirm-credits', '--mock', '--json']).stdout
    );
    assert.equal(execRes.ok, true);
    assert.equal(execRes.completed, 2);

    const imgAssetId = execRes.results.find((r) => r.key === 'adv-img').assetIds[0];
    const vidAssetId = execRes.results.find((r) => r.key === 'adv-vid').assetIds[0];
    const imgShow = JSON.parse(runGflow(['show', imgAssetId, '--json']).stdout);
    const vidShow = JSON.parse(runGflow(['show', vidAssetId, '--json']).stdout);
    assert.equal(imgShow.asset.seed, 'seed-1234');
    assert.equal(vidShow.asset.audio, false);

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

  it('estimates credits accurately for music defaults, model-only inference, and rejects invalid CLI flags', () => {
    // 1) gflow credits -t music --json
    const musicDef = JSON.parse(runGflow(['credits', '-t', 'music', '--mock', '--json']).stdout);
    assert.equal(musicDef.ok, true);
    assert.equal(musicDef.estimate.model, 'lyria-3.5');
    assert.equal(musicDef.estimate.type, 'music');
    assert.equal(musicDef.estimate.quality, 'standard');
    assert.equal(musicDef.estimate.duration, 60);
    assert.equal(musicDef.estimate.estimatedTotalCredits, 0);
    assert.equal(musicDef.estimate.isFree, true);
    assert.equal(musicDef.estimate.requiresConfirmation, false);

    // 2) gflow credits -m lyria-3-pro --json (model-only music type inference)
    const musicPro = JSON.parse(runGflow(['credits', '-m', 'lyria-3-pro', '--mock', '--json']).stdout);
    assert.equal(musicPro.ok, true);
    assert.equal(musicPro.estimate.model, 'lyria-3-pro');
    assert.equal(musicPro.estimate.type, 'music');
    assert.equal(musicPro.estimate.duration, 60);
    assert.equal(musicPro.estimate.estimatedTotalCredits, 5);
    assert.equal(musicPro.estimate.isFree, false);
    assert.equal(musicPro.estimate.requiresConfirmation, true);

    // 3) gflow credits -m nano-banana-pro -q 4k --json (model-only image type inference)
    const img4k = JSON.parse(
      runGflow(['credits', '-m', 'nano-banana-pro', '-q', '4k', '--mock', '--json']).stdout
    );
    assert.equal(img4k.ok, true);
    assert.equal(img4k.estimate.model, 'nano-banana-pro');
    assert.equal(img4k.estimate.type, 'image');
    assert.equal(img4k.estimate.quality, '4k');
    assert.equal(img4k.estimate.duration, null);
    assert.equal(img4k.estimate.estimatedTotalCredits, 5);
    assert.equal(img4k.estimate.isFree, false);
    assert.equal(img4k.estimate.requiresConfirmation, true);

    // 4) Invalid CLI inputs return structured JSON errors
    for (const badArgs of [
      ['credits', '-t', 'video', '-d', '-10', '--mock', '--json'],
      ['credits', '-t', 'video', '-d', '0', '--mock', '--json'],
      ['credits', '-t', 'video', '-d', 'Infinity', '--mock', '--json'],
      ['credits', '-t', 'music', '-d', '3', '--mock', '--json'],
      ['credits', '-t', 'video', '-n', '1.5', '--mock', '--json'],
      ['credits', '-t', 'video', '-n', '0', '--mock', '--json']
    ]) {
      const res = runGflow(badArgs, { expectFail: true });
      assert.equal(res.code, 1);
      const errJson = JSON.parse(res.stdout);
      assert.equal(errJson.ok, false);
      assert.equal(errJson.code, 'ERROR');
      assert.ok(errJson.error.length > 0);
    }

    // 5) Unknown model without --type formats cleanly without "undefined"
    const unknownRes = runGflow(['credits', '-m', 'nonexistent-model', '--mock', '--json'], {
      expectFail: true
    });
    assert.equal(unknownRes.code, 1);
    const unknownJson = JSON.parse(unknownRes.stdout);
    assert.equal(unknownJson.ok, false);
    assert.doesNotMatch(unknownJson.error, /undefined/i);
  });
});

describe('estimateCredits & getTypeDefaults unit tests', () => {
  it('resolves model type for untyped 4K images and computes exact credits', () => {
    const est = estimateCredits({ modelId: 'nano-banana-pro', quality: '4k', count: 2 });
    assert.equal(est.model, 'nano-banana-pro');
    assert.equal(est.type, 'image');
    assert.equal(est.quality, '4k');
    assert.equal(est.count, 2);
    assert.equal(est.duration, null);
    assert.equal(est.creditsPerItem, 5);
    assert.equal(est.estimatedTotalCredits, 10);
    assert.equal(est.isFree, false);
    assert.equal(est.requiresConfirmation, true);
  });

  it('uses type-specific default durations when omitted or null', () => {
    const musicDefault = estimateCredits({ modelId: 'lyria-3.5' });
    assert.equal(musicDefault.type, 'music');
    assert.equal(musicDefault.duration, 60);
    assert.equal(musicDefault.estimatedTotalCredits, 0);
    assert.equal(musicDefault.requiresConfirmation, false);

    const musicNullDuration = estimateCredits({ modelId: 'lyria-3-pro', duration: null });
    assert.equal(musicNullDuration.type, 'music');
    assert.equal(musicNullDuration.duration, 60);
    assert.equal(musicNullDuration.estimatedTotalCredits, 5);
    assert.equal(musicNullDuration.requiresConfirmation, true);

    const videoDefault = estimateCredits({ modelId: 'omni-flash-1.2', duration: null });
    assert.equal(videoDefault.type, 'video');
    assert.equal(videoDefault.duration, 5);
    assert.equal(videoDefault.creditsPerItem, 15);
    assert.equal(videoDefault.estimatedTotalCredits, 15);
    assert.equal(videoDefault.requiresConfirmation, true);
  });

  it('throws clean errors for unknown models, invalid durations, and invalid counts', () => {
    assert.throws(
      () => estimateCredits({ modelId: 'does-not-exist' }),
      (err) => err instanceof Error && !/undefined/i.test(err.message)
    );

    for (const badDuration of [-10, 0, Infinity, -Infinity, NaN, 16]) {
      assert.throws(
        () => estimateCredits({ modelId: 'omni-flash-1.2', duration: badDuration }),
        /Video süresi/
      );
    }

    for (const badMusicDuration of [-10, 0, 4, 301, Infinity, NaN]) {
      assert.throws(
        () => estimateCredits({ modelId: 'lyria-3.5', duration: badMusicDuration }),
        /Müzik süresi/
      );
    }

    for (const badCount of [1.5, 0, -1, 5, Infinity, NaN, null]) {
      assert.throws(
        () => estimateCredits({ modelId: 'nano-banana-pro', quality: '4k', count: badCount }),
        /Adet/
      );
    }
  });

  it('returns shared defaults per media type via getTypeDefaults', () => {
    assert.deepEqual(getTypeDefaults('image'), {
      model: 'nano-banana',
      quality: 'standard',
      duration: null
    });
    assert.deepEqual(getTypeDefaults('video'), {
      model: 'veo-3.1-lite',
      quality: '720p',
      duration: 5
    });
    assert.deepEqual(getTypeDefaults('music'), {
      model: 'lyria-3.5',
      quality: 'standard',
      duration: 60
    });
  });
});

describe('catalog hardening unit tests', () => {
  let unitHome;
  let prevHome;

  function seedAsset(overrides = {}) {
    const job = createJob({
      type: overrides.type || 'image',
      prompt: overrides.prompt || 'unit test prompt',
      model: overrides.model || 'nano-banana',
      aspectRatio: overrides.aspectRatio || '1:1',
      quality: overrides.quality || 'standard',
      count: 1
    });

    const filePath = overrides.filePath ?? path.join(unitHome, `${job.id}.png`);
    if (overrides.createFile !== false && !fs.existsSync(filePath)) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, overrides.content ?? `content-${job.id}`);
    }

    return recordAsset({
      jobId: job.id,
      type: overrides.type || 'image',
      prompt: overrides.prompt || 'unit test prompt',
      model: overrides.model || 'nano-banana',
      aspectRatio: overrides.aspectRatio || '1:1',
      quality: overrides.quality || 'standard',
      filePath,
      tags: overrides.tags || [],
      project: overrides.project || null,
      expiresAt: overrides.expiresAt || null
    });
  }

  before(() => {
    prevHome = process.env.GFLOW_HOME;
    unitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-catalog-unit-'));
    closeDb();
    process.env.GFLOW_HOME = unitHome;
  });

  after(() => {
    closeDb();
    if (prevHome === undefined) {
      delete process.env.GFLOW_HOME;
    } else {
      process.env.GFLOW_HOME = prevHome;
    }
    fs.rmSync(unitHome, { recursive: true, force: true });
  });

  it('deleteAsset deletes DB row before unlinking file and handles ENOENT gracefully', () => {
    const asset = seedAsset({ prompt: 'db-first delete check' });
    const db = getDb();

    // Block SQLite DELETE to prove file on disk is left untouched when DB fails
    db.exec(`
      CREATE TRIGGER block_delete_test
      BEFORE DELETE ON assets
      WHEN OLD.id = '${asset.id}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated db delete failure');
      END;
    `);
    try {
      assert.throws(() => deleteAsset(asset.id, { deleteFile: true }), /simulated db delete failure/);
      assert.equal(fs.existsSync(asset.filePath), true);
      assert.ok(getAsset(asset.id));
    } finally {
      db.exec('DROP TRIGGER IF EXISTS block_delete_test;');
    }

    // Missing file on disk (ENOENT) should still delete row and return fileDeleted: false
    fs.unlinkSync(asset.filePath);
    const res = deleteAsset(asset.id, { deleteFile: true });
    assert.deepEqual(res, {
      deleted: true,
      id: asset.id,
      fileDeleted: false,
      filePath: asset.filePath
    });
    assert.equal(getAsset(asset.id), null);
  });

  it('pruneExpiredAssets deletes DB row before unlinking and reports DB and file failures', () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const dbFailAsset = seedAsset({ prompt: 'prune db fail', expiresAt: past });
    const dirPath = path.join(unitHome, 'non-unlinkable-dir');
    const fileFailAsset = seedAsset({
      prompt: 'prune file fail',
      filePath: dirPath,
      createFile: false,
      expiresAt: past
    });
    fs.mkdirSync(dirPath, { recursive: true });

    const db = getDb();
    db.exec(`
      CREATE TRIGGER block_prune_db_fail
      BEFORE DELETE ON assets
      WHEN OLD.id = '${dbFailAsset.id}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated prune db failure');
      END;
    `);

    try {
      const res = pruneExpiredAssets({ dryRun: false });
      assert.equal(res.failedCount, 2);
      assert.equal(res.failed.length, 2);

      const dbErr = res.failed.find((f) => f.id === dbFailAsset.id);
      assert.ok(dbErr);
      assert.equal(dbErr.stage, 'db');
      assert.match(dbErr.error, /simulated prune db failure/);
      // File must stay untouched because DB delete failed first
      assert.equal(fs.existsSync(dbFailAsset.filePath), true);
      assert.ok(getAsset(dbFailAsset.id));

      const fileErr = res.failed.find((f) => f.id === fileFailAsset.id);
      assert.ok(fileErr);
      assert.equal(fileErr.stage, 'file');
      // DB row was deleted before unlink failed
      assert.equal(getAsset(fileFailAsset.id), null);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS block_prune_db_fail;');
      deleteAsset(dbFailAsset.id, { deleteFile: true });
    }
  });

  it('exportAssets disambiguates colliding basenames, case-only collisions, and pre-existing files', () => {
    const a1 = seedAsset({
      project: 'export-collision',
      filePath: path.join(unitHome, 'dir1', 'hero.png'),
      content: 'file-one'
    });
    const a2 = seedAsset({
      project: 'export-collision',
      filePath: path.join(unitHome, 'dir2', 'hero.png'),
      content: 'file-two'
    });
    const a3 = seedAsset({
      project: 'export-collision',
      filePath: path.join(unitHome, 'dir3', 'HERO.PNG'),
      content: 'file-three'
    });
    const a4 = seedAsset({
      project: 'export-collision',
      filePath: path.join(unitHome, 'dir4', 'existing.png'),
      content: 'file-four'
    });

    const outDir = path.join(unitHome, 'export-out');
    fs.mkdirSync(outDir, { recursive: true });
    // Pre-populate both base name and _<id> name for a4 to force numeric suffix
    fs.writeFileSync(path.join(outDir, 'existing.png'), 'pre-existing');
    fs.writeFileSync(path.join(outDir, `existing_${a4.id}.png`), 'pre-existing-id');

    const res = exportAssets({ outDir, project: 'export-collision' });
    assert.equal(res.count, 4);

    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
    assert.equal(manifest.count, 4);

    const byId = new Map(manifest.assets.map((item) => [item.id, item]));
    const exportedLowerNames = new Set(manifest.assets.map((item) => path.basename(item.exportedPath).toLowerCase()));
    assert.equal(exportedLowerNames.size, 4);

    assert.equal(fs.readFileSync(byId.get(a1.id).exportedPath, 'utf8'), 'file-one');
    assert.equal(fs.readFileSync(byId.get(a2.id).exportedPath, 'utf8'), 'file-two');
    assert.equal(fs.readFileSync(byId.get(a3.id).exportedPath, 'utf8'), 'file-three');
    assert.equal(fs.readFileSync(byId.get(a4.id).exportedPath, 'utf8'), 'file-four');
    assert.equal(path.basename(byId.get(a4.id).exportedPath), `existing_${a4.id}_2.png`);
    // Pre-existing files were not overwritten
    assert.equal(fs.readFileSync(path.join(outDir, 'existing.png'), 'utf8'), 'pre-existing');
    assert.equal(fs.readFileSync(path.join(outDir, `existing_${a4.id}.png`), 'utf8'), 'pre-existing-id');
  });

  it('escapes LIKE wildcards in listAssets tags and searchAssets queries', () => {
    const pctAsset = seedAsset({
      project: 'like-test',
      prompt: 'Save 50% today',
      tags: ['100%']
    });
    seedAsset({
      project: 'like-test',
      prompt: 'Save 500 today',
      tags: ['1000']
    });
    const underAsset = seedAsset({
      project: 'like-test',
      prompt: 'Code a_b pattern',
      tags: ['a_b']
    });
    seedAsset({
      project: 'like-test',
      prompt: 'Code axb pattern',
      tags: ['axb']
    });
    const slashAsset = seedAsset({
      project: 'like-test',
      prompt: 'Path c\\d segment',
      tags: ['c\\d']
    });

    const pctTagged = listAssets({ project: 'like-test', tag: '100%' });
    assert.deepEqual(pctTagged.map((a) => a.id), [pctAsset.id]);

    const underTagged = listAssets({ project: 'like-test', tag: 'a_b' });
    assert.deepEqual(underTagged.map((a) => a.id), [underAsset.id]);

    const slashTagged = listAssets({ project: 'like-test', tag: 'c\\d' });
    assert.deepEqual(slashTagged.map((a) => a.id), [slashAsset.id]);

    const pctSearched = searchAssets('50%');
    assert.deepEqual(pctSearched.map((a) => a.id), [pctAsset.id]);

    const underSearched = searchAssets('a_b');
    assert.deepEqual(underSearched.map((a) => a.id), [underAsset.id]);

    const slashSearched = searchAssets('c\\d');
    assert.deepEqual(slashSearched.map((a) => a.id), [slashAsset.id]);
  });

  it('normalizes limit and offset in listAssets and searchAssets', () => {
    assert.deepEqual(listAssets({ limit: 0 }), []);
    assert.deepEqual(listAssets({ limit: -1 }), []);
    assert.ok(listAssets({ limit: undefined }).length > 0);
    assert.ok(listAssets({ limit: Number.NaN }).length > 0);
    assert.deepEqual(listAssets({ limit: 2, offset: -5 }).map((a) => a.id), listAssets({ limit: 2, offset: 0 }).map((a) => a.id));

    assert.deepEqual(searchAssets('Save', { limit: 0 }), []);
    assert.deepEqual(searchAssets('Save', { limit: -1 }), []);
    assert.ok(searchAssets('Save', { limit: undefined }).length > 0);
    assert.ok(searchAssets('Save', { limit: Number.NaN }).length > 0);
  });
});

// --- Mock Playwright helpers for unit testing ---

function createMockLocator(spec = {}) {
  const state = {
    visible: spec.visible ?? true,
    value: spec.value ?? '',
    text: spec.text ?? '',
    attrs: { ...(spec.attrs || {}) },
    clicks: 0,
    fills: [],
    ...spec.state
  };

  const loc = {
    _state: state,
    first() {
      return loc;
    },
    last() {
      return loc;
    },
    filter({ hasText } = {}) {
      if (typeof spec.filter === 'function') {
        return spec.filter(hasText);
      }
      if (!hasText) return loc;
      const matches = hasText instanceof RegExp ? hasText.test(state.text) : state.text.includes(String(hasText));
      return matches ? loc : createMockLocator({ visible: false });
    },
    async isVisible() {
      return Boolean(typeof spec.isVisible === 'function' ? spec.isVisible(state) : state.visible);
    },
    async click() {
      state.clicks++;
      if (spec.clickError) throw spec.clickError;
      if (typeof spec.onClick === 'function') await spec.onClick(state);
    },
    async getAttribute(name) {
      if (typeof spec.getAttribute === 'function') return spec.getAttribute(name, state);
      return name in state.attrs ? state.attrs[name] : null;
    },
    async innerText() {
      if (typeof spec.innerText === 'function') return spec.innerText(state);
      return state.text;
    },
    async textContent() {
      return state.text;
    },
    async inputValue() {
      if (spec.isContentEditable) throw new Error('Element is not an <input>, <textarea> or <select>');
      return state.value;
    },
    async fill(nextVal) {
      state.fills.push(nextVal);
      if (spec.isContentEditable) {
        state.text = nextVal;
      } else {
        state.value = nextVal;
      }
    },
    async scrollIntoViewIfNeeded() {},
    async boundingBox() {
      return null;
    },
    async waitFor() {},
    async count() {
      return state.visible ? 1 : 0;
    }
  };
  return loc;
}

function createMockKeyboard(fieldState, { clearOnShortcut = null } = {}) {
  const pressed = [];
  const inserted = [];
  let selectedAll = false;

  return {
    pressed,
    inserted,
    async press(key) {
      pressed.push(key);
      if (clearOnShortcut && key === clearOnShortcut) {
        selectedAll = true;
      } else if (key === 'Backspace' && selectedAll) {
        if (fieldState.isContentEditable) fieldState.text = '';
        else fieldState.value = '';
        selectedAll = false;
      } else {
        selectedAll = false;
      }
    },
    async insertText(txt) {
      inserted.push(txt);
      if (fieldState.isContentEditable) fieldState.text += txt;
      else fieldState.value += txt;
    }
  };
}

function createFlowSettingsMockPage(overrides = {}) {
  const clicked = [];
  const state = {
    triggerVisible: overrides.triggerVisible ?? true,
    triggerClickError: overrides.triggerClickError ?? null,
    agentFound: overrides.agentFound ?? true,
    agentPressed: overrides.agentPressed ?? false,
    agentSticky: overrides.agentSticky ?? false,
    agentClickError: overrides.agentClickError ?? null,
    generateClicked: false,
    modelLabel: overrides.modelLabel ?? 'Nano Banana',
    dropdownVisible: overrides.dropdownVisible ?? true,
    dropdownClickError: overrides.dropdownClickError ?? null,
    modelOptions: overrides.modelOptions ?? ['Nano Banana', 'Veo 3.1 Lite', 'Veo 3.1 Fast'],
    modelOptionClickError: overrides.modelOptionClickError ?? null,
    modelSticky: overrides.modelSticky ?? false,
    audioVisible: overrides.audioVisible ?? true,
    audioChecked: overrides.audioChecked ?? true,
    audioSticky: overrides.audioSticky ?? false,
    audioClickError: overrides.audioClickError ?? null,
    radios: overrides.radios ?? [
      { text: 'Image', checked: true },
      { text: 'Video', checked: false },
      { text: '16:9', checked: true },
      { text: '9:16', checked: false },
      { text: '1:1', checked: false },
      { text: 'Standard', checked: true },
      { text: '720p', checked: false },
      { text: '1080p', checked: false },
      { text: 'x1', checked: true },
      { text: 'x2', checked: false },
      { text: '5s', checked: true },
      { text: '8s', checked: false }
    ]
  };

  const radioLocators = state.radios.map((r) =>
    createMockLocator({
      visible: r.visible ?? true,
      text: r.text,
      attrs: { 'aria-checked': String(Boolean(r.checked)) },
      clickError: r.clickError ?? null,
      onClick: (s) => {
        clicked.push(`radio:${r.text}`);
        if (!r.sticky) {
          s.attrs['aria-checked'] = 'true';
        }
      }
    })
  );

  const triggerLoc = createMockLocator({
    visible: state.triggerVisible,
    clickError: state.triggerClickError,
    onClick: () => clicked.push('settingsTrigger')
  });

  const agentLoc = createMockLocator({
    visible: state.agentFound,
    attrs: { 'aria-pressed': String(Boolean(state.agentPressed)) },
    clickError: state.agentClickError,
    onClick: (s) => {
      clicked.push('agentMode');
      if (!state.agentSticky) {
        const next = s.attrs['aria-pressed'] !== 'true';
        s.attrs['aria-pressed'] = String(next);
      }
    }
  });

  const audioLoc = createMockLocator({
    visible: state.audioVisible,
    attrs: { 'aria-checked': String(Boolean(state.audioChecked)) },
    clickError: state.audioClickError,
    onClick: (s) => {
      clicked.push('audio');
      if (!state.audioSticky) {
        const next = s.attrs['aria-checked'] !== 'true';
        s.attrs['aria-checked'] = String(next);
      }
    }
  });

  const modelDropdownLoc = createMockLocator({
    visible: state.dropdownVisible,
    text: state.modelLabel,
    clickError: state.dropdownClickError,
    innerText: () => state.modelLabel,
    onClick: () => clicked.push('modelDropdown')
  });

  const generateLoc = createMockLocator({
    visible: true,
    onClick: () => {
      state.generateClicked = true;
      clicked.push('generate');
    }
  });

  const promptLoc = createMockLocator({ visible: true, value: '' });

  const page = {
    _state: state,
    _clicked: clicked,
    url: () => 'https://flow.google.com/project/mock',
    keyboard: {
      pressed: [],
      async press(k) {
        this.pressed.push(k);
      },
      async insertText() {}
    },
    mouse: {
      async move() {},
      async down() {},
      async up() {}
    },
    on() {},
    off() {},
    async waitForLoadState() {},
    async evaluate() {
      return {
        email: 'tester@example.com',
        credits: 500,
        hasPromptBox: true,
        hasNewProject: false,
        hasSignInButton: false
      };
    },
    locator(selector) {
      if (selector.includes('Ayarlar tetikleyicisi') || selector.includes('Settings trigger')) {
        return triggerLoc;
      }
      if (selector.includes('right_panel_close')) {
        return createMockLocator({ visible: false });
      }
      if (selector.includes('Flow ajanı') || selector.includes('Flow agent')) {
        return agentLoc;
      }
      if (selector.includes('audio') || selector.includes('ses')) {
        return audioLoc;
      }
      if (selector.includes('Model ailesi') || selector.includes('Select model')) {
        return modelDropdownLoc;
      }
      if (selector.includes('[role="menuitem"]')) {
        return {
          filter({ hasText }) {
            const match = state.modelOptions.find((lbl) =>
              hasText instanceof RegExp ? hasText.test(lbl) : lbl.includes(String(hasText))
            );
            if (!match) return createMockLocator({ visible: false });
            return createMockLocator({
              visible: true,
              text: match,
              clickError: state.modelOptionClickError,
              onClick: () => {
                clicked.push(`modelOption:${match}`);
                if (!state.modelSticky) {
                  state.modelLabel = match;
                }
              }
            });
          }
        };
      }
      if (selector.includes('button[role="radio"]')) {
        return {
          filter({ hasText }) {
            const found = radioLocators.find((rl) =>
              hasText instanceof RegExp ? hasText.test(rl._state.text) : rl._state.text.includes(String(hasText))
            );
            return found || createMockLocator({ visible: false });
          }
        };
      }
      if (selector.includes('Oluşturmaya başla') || selector.includes('Generate')) {
        return generateLoc;
      }
      if (selector.includes('role="textbox"')) {
        return promptLoc;
      }
      return createMockLocator({ visible: false });
    }
  };

  return page;
}

describe('platform-aware clearing and fail-fast UI setting verification', () => {
  it('clears fields with Meta+A on darwin and Control+A on non-darwin, falling back to Playwright fill when stale text remains', async () => {
    assert.equal(getSelectAllShortcut('darwin'), 'Meta+A');
    assert.equal(getSelectAllShortcut('linux'), 'Control+A');
    assert.equal(getSelectAllShortcut('win32'), 'Control+A');

    // 1) darwin: Meta+A + Backspace clears cleanly
    const darwinLoc = createMockLocator({ value: 'stale mac prompt' });
    const darwinKb = createMockKeyboard(darwinLoc._state, { clearOnShortcut: 'Meta+A' });
    const darwinPage = { keyboard: darwinKb };
    const darwinHuman = createHumanizer({ enabled: false, platform: 'darwin' });

    await darwinHuman.typeText(darwinPage, darwinLoc, 'fresh mac prompt');
    assert.deepEqual(darwinKb.pressed, ['Meta+A', 'Backspace']);
    assert.equal(darwinLoc._state.fills.length, 0);
    assert.equal(darwinLoc._state.value, 'fresh mac prompt');

    // 2) darwin with stubborn stale text (e.g. contenteditable where shortcut didn't clear): falls back to locator.fill('')
    const stubbornLoc = createMockLocator({ text: 'stuck stale text', isContentEditable: true });
    stubbornLoc._state.isContentEditable = true;
    const stubbornKb = createMockKeyboard(stubbornLoc._state, { clearOnShortcut: null });
    const stubbornPage = { keyboard: stubbornKb };

    await clearInputField(stubbornPage, stubbornLoc, { platform: 'darwin' });
    assert.deepEqual(stubbornKb.pressed, ['Meta+A', 'Backspace']);
    assert.deepEqual(stubbornLoc._state.fills, ['']);
    assert.equal(stubbornLoc._state.text, '');

    // 3) non-darwin (linux): Control+A + Backspace
    const linuxLoc = createMockLocator({ value: 'stale linux prompt' });
    const linuxKb = createMockKeyboard(linuxLoc._state, { clearOnShortcut: 'Control+A' });
    const linuxPage = { keyboard: linuxKb };
    const linuxHuman = createHumanizer({ enabled: false, platform: 'linux' });

    await linuxHuman.typeText(linuxPage, linuxLoc, 'fresh linux prompt');
    assert.deepEqual(linuxKb.pressed, ['Control+A', 'Backspace']);
    assert.equal(linuxLoc._state.value, 'fresh linux prompt');
  });

  it('uses platform-aware clearing in fillPromptBox and fillLyricsBox on darwin without leaving stale text', async () => {
    // fillPromptBox without humanizer on darwin
    const promptLoc = createMockLocator({ text: 'old prompt text', isContentEditable: true });
    promptLoc._state.isContentEditable = true;
    const promptKb = createMockKeyboard(promptLoc._state, { clearOnShortcut: 'Meta+A' });
    const promptPage = {
      keyboard: promptKb,
      locator: (sel) => (sel.includes('role="textbox"') ? promptLoc : createMockLocator({ visible: false }))
    };

    await fillPromptBox(promptPage, 'new prompt text', {}, null, { platform: 'darwin' });
    assert.deepEqual(promptKb.pressed, ['Meta+A', 'Backspace']);
    assert.equal(promptLoc._state.text, 'new prompt text');

    // fillLyricsBox with clearIfEmpty=true on darwin
    const lyricsLoc = createMockLocator({ value: 'old stale lyrics' });
    const lyricsKb = createMockKeyboard(lyricsLoc._state, { clearOnShortcut: 'Meta+A' });
    const lyricsPage = {
      keyboard: lyricsKb,
      locator: (sel) => (sel.includes('Lyrics') ? lyricsLoc : createMockLocator({ visible: false }))
    };
    const humanDarwin = createHumanizer({ enabled: false, platform: 'darwin' });

    await fillLyricsBox(lyricsPage, '', {}, humanDarwin, { clearIfEmpty: true });
    assert.deepEqual(lyricsKb.pressed, ['Meta+A', 'Backspace']);
    assert.equal(lyricsLoc._state.value, '');

    // fillLyricsBox typing new lyrics on darwin
    lyricsLoc._state.value = 'another stale line';
    lyricsKb.pressed.length = 0;
    await fillLyricsBox(lyricsPage, 'brand new verse', {}, humanDarwin);
    assert.deepEqual(lyricsKb.pressed, ['Meta+A', 'Backspace']);
    assert.equal(lyricsLoc._state.value, 'brand new verse');
  });

  it('verifies setAgentMode state, preserves { found, agentMode }, and surfaces click failures', async () => {
    const human = createHumanizer({ enabled: false });

    // Toggles from false -> true
    const okPage = createFlowSettingsMockPage({ agentFound: true, agentPressed: false });
    const res1 = await setAgentMode(okPage, true, human);
    assert.deepEqual(res1, { found: true, agentMode: true });

    // Missing toggle returns found: false
    const missingPage = createFlowSettingsMockPage({ agentFound: false });
    const res2 = await setAgentMode(missingPage, false, human);
    assert.deepEqual(res2, { found: false, agentMode: false });

    // Click error is NOT swallowed and throws UI_SETTING_FAILED
    const errPage = createFlowSettingsMockPage({
      agentFound: true,
      agentPressed: false,
      agentClickError: new Error('button detached')
    });
    await assert.rejects(
      () => setAgentMode(errPage, true, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );
  });

  it('applies and verifies video duration & audio in applySettingsOnPage and rejects with UI_SETTING_FAILED on any missing/failed control', async () => {
    const human = createHumanizer({ enabled: false });

    // 1) Happy path: video with duration=8, audio=false, 1080p, 9:16, veo-3.1-fast
    const videoPage = createFlowSettingsMockPage({ modelLabel: 'Veo 3.1 Lite', audioChecked: true });
    await applySettingsOnPage(
      videoPage,
      {
        type: 'video',
        model: { id: 'veo-3.1-fast', displayName: 'Veo 3.1 Fast', uiLabels: ['Veo 3.1 Fast'] },
        aspectRatio: '9:16',
        quality: '1080p',
        count: 1,
        duration: 8,
        audio: false
      },
      human
    );
    assert.ok(videoPage._clicked.includes('radio:8s'));
    assert.ok(videoPage._clicked.includes('audio'));
    assert.equal(videoPage._state.modelLabel, 'Veo 3.1 Fast');

    // 2) Hidden settings trigger -> UI_SETTING_FAILED
    const hiddenTriggerPage = createFlowSettingsMockPage({ triggerVisible: false });
    await assert.rejects(
      () => applySettingsOnPage(hiddenTriggerPage, { type: 'image', aspectRatio: '16:9' }, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 3) Click error on radio -> UI_SETTING_FAILED
    const clickErrPage = createFlowSettingsMockPage({
      radios: [
        { text: 'Image', checked: true },
        { text: '16:9', checked: false, clickError: new Error('intercepted') }
      ]
    });
    await assert.rejects(
      () => applySettingsOnPage(clickErrPage, { type: 'image', aspectRatio: '16:9' }, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 4) Missing video duration control -> UI_SETTING_FAILED
    const noDurationPage = createFlowSettingsMockPage({
      radios: [
        { text: 'Video', checked: true },
        { text: '16:9', checked: true },
        { text: '720p', checked: true },
        { text: 'x1', checked: true }
      ]
    });
    await assert.rejects(
      () =>
        applySettingsOnPage(
          noDurationPage,
          { type: 'video', aspectRatio: '16:9', quality: '720p', count: 1, duration: 8, audio: false },
          human
        ),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 5) Audio toggle fails to change state -> UI_SETTING_FAILED
    const stickyAudioPage = createFlowSettingsMockPage({ audioChecked: true, audioSticky: true });
    await assert.rejects(
      () =>
        applySettingsOnPage(
          stickyAudioPage,
          { type: 'video', aspectRatio: '16:9', quality: '720p', count: 1, duration: 8, audio: false },
          human
        ),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 6) Model dropdown fails to update label -> UI_SETTING_FAILED
    const stickyModelPage = createFlowSettingsMockPage({ modelLabel: 'Nano Banana', modelSticky: true });
    await assert.rejects(
      () =>
        applySettingsOnPage(
          stickyModelPage,
          {
            type: 'video',
            model: { id: 'veo-3.1-fast', displayName: 'Veo 3.1 Fast', uiLabels: ['Veo 3.1 Fast'] },
            aspectRatio: '16:9',
            quality: '720p',
            count: 1,
            duration: 5,
            audio: true
          },
          human
        ),
      (err) => err.code === 'UI_SETTING_FAILED'
    );
  });

  it('supports new Flow slash-command UI (/image, /video) in setAgentMode and skips type radio when command pill is active', async () => {
    const human = createHumanizer({ enabled: false });
    const createSlashUiPage = ({ initialCmd = null } = {}) => {
      let activeCmd = initialCmd;
      let typedText = '';
      const clicked = [];

      const textboxLoc = createMockLocator({ visible: true, text: '' });
      const agentSettingsLoc = {
        first() { return this; },
        async isVisible() { return !activeCmd; }
      };
      const removeCmdLoc = {
        first() { return this; },
        async isVisible() { return Boolean(activeCmd); },
        async click() {
          clicked.push(`remove:${activeCmd}`);
          activeCmd = null;
        }
      };
      const triggerLoc = {
        first() { return this; },
        async isVisible() { return Boolean(activeCmd); },
        async click() { clicked.push('trigger'); }
      };
      const ratioRadio = createMockLocator({ visible: true, text: '16:9', attrs: { 'aria-checked': 'true' } });
      const countRadio = createMockLocator({ visible: true, text: 'x1', attrs: { 'aria-checked': 'true' } });
      const modelDropdownLoc = createMockLocator({ visible: true, text: 'Nano Banana 3' });

      return {
        _clicked: clicked,
        _getActiveCmd: () => activeCmd,
        keyboard: {
          async press(key) {
            if (key === 'Backspace') typedText = '';
            if (key === 'Enter' && /^\/(image|video)$/i.test(typedText)) {
              activeCmd = typedText.toLowerCase();
              typedText = '';
            }
          },
          async type(text) {
            typedText += text;
          }
        },
        locator(selector) {
          if (selector.includes('right_panel_close') || selector.includes('Flow ajanı') || selector.includes('Flow agent')) {
            return createMockLocator({ visible: false });
          }
          if (selector.includes('Agent settings') || selector.includes('Ajan ayarları')) {
            return agentSettingsLoc;
          }
          if (selector.includes('Komutu kaldır') || selector.includes('Remove command')) {
            return removeCmdLoc;
          }
          if (selector.includes('Ayarlar tetikleyicisi') || selector.includes('Settings trigger')) {
            return triggerLoc;
          }
          if (selector.includes('role="textbox"')) {
            return textboxLoc;
          }
          if (selector.includes('[role="option"]')) {
            return {
              filter({ hasText }) {
                const candidate = typedText.trim();
                const matches = candidate && (hasText instanceof RegExp ? hasText.test(candidate) : candidate.includes(String(hasText)));
                if (!matches) return createMockLocator({ visible: false });
                return createMockLocator({
                  visible: true,
                  text: candidate,
                  onClick: () => {
                    clicked.push(`option:${candidate}`);
                    activeCmd = candidate.toLowerCase();
                    typedText = '';
                  }
                });
              }
            };
          }
          if (selector.includes('Model ailesi') || selector.includes('Select model')) {
            return modelDropdownLoc;
          }
          if (selector.includes('button[role="radio"]')) {
            return {
              filter({ hasText }) {
                for (const rl of [ratioRadio, countRadio]) {
                  if (hasText instanceof RegExp ? hasText.test(rl._state.text) : rl._state.text.includes(String(hasText))) {
                    return rl;
                  }
                }
                return createMockLocator({ visible: false });
              }
            };
          }
          return createMockLocator({ visible: false });
        }
      };
    };

    // 1) Direct image mode types /image, selects option, reveals Settings trigger
    const imgPage = createSlashUiPage();
    const resImg = await setAgentMode(imgPage, false, human, { type: 'image' });
    assert.deepEqual(resImg, { found: true, agentMode: false });
    assert.equal(imgPage._getActiveCmd(), '/image');
    assert.ok(imgPage._clicked.includes('option:/image'));

    // 2) applySettingsOnPage skips missing Resim/Video radio when command pill is active
    await applySettingsOnPage(
      imgPage,
      {
        type: 'image',
        model: { id: 'nano-banana', displayName: 'Nano Banana', uiLabels: ['Nano Banana'] },
        aspectRatio: '16:9',
        count: 1
      },
      human
    );

    // 3) Switching to agent mode removes active command pill and restores Agent settings
    const resAgent = await setAgentMode(imgPage, true, human, { type: 'image' });
    assert.deepEqual(resAgent, { found: true, agentMode: true });
    assert.equal(imgPage._getActiveCmd(), null);
    assert.ok(imgPage._clicked.includes('remove:/image'));

    // 4) Switching from /image to /video replaces the pill cleanly
    const vidPage = createSlashUiPage({ initialCmd: '/image' });
    const resVid = await setAgentMode(vidPage, false, human, { type: 'video' });
    assert.deepEqual(resVid, { found: true, agentMode: false });
    assert.equal(vidPage._getActiveCmd(), '/video');
    assert.ok(vidPage._clicked.includes('remove:/image'));
    assert.ok(vidPage._clicked.includes('option:/video'));
  });

  it('supports the aspect ratio dropdown and missing image quality control', async () => {
    const human = createHumanizer({ enabled: false });
    const createDropdownPage = ({ sticky = false } = {}) => {
      const page = createFlowSettingsMockPage({
        radios: [
          { text: 'Image', checked: true },
          { text: 'x1', checked: true }
        ]
      });
      const state = { ratio: '16:9', clicks: 0 };
      const baseLocator = page.locator.bind(page);
      const dropdown = {
        first: () => dropdown,
        isVisible: async () => true,
        innerText: async () => `${state.ratio}\narrow_drop_down`,
        click: async () => {
          state.clicks++;
        }
      };
      page.locator = (selector) => {
        if (selector.includes('Aspect ratio')) return dropdown;
        if (selector.includes('menuitemradio')) {
          return {
            filter: ({ hasText }) => {
              const option = {
                first: () => option,
                click: async () => {
                  if (!sticky) state.ratio = ['16:9', '9:16', '1:1'].find((r) => hasText.test(r));
                }
              };
              return option;
            }
          };
        }
        return baseLocator(selector);
      };
      return { page, state };
    };
    const settings = { type: 'image', aspectRatio: '9:16', quality: 'standard', count: 1 };

    // Farklı oran menüden seçilir, kalite kontrolü olmaması hata vermez
    const changed = createDropdownPage();
    await applySettingsOnPage(changed.page, settings, null);
    assert.equal(changed.state.ratio, '9:16');

    // Oran zaten seçiliyse menü açılmaz
    const same = createDropdownPage();
    await applySettingsOnPage(same.page, { ...settings, aspectRatio: '16:9' }, null);
    assert.equal(same.state.clicks, 0);

    // Oran değişmezse veya açıkça istenen kalite bulunamazsa üretim durur
    await assert.rejects(
      () => applySettingsOnPage(createDropdownPage({ sticky: true }).page, settings, null),
      (err) => err.code === 'UI_SETTING_FAILED'
    );
    await assert.rejects(
      () => applySettingsOnPage(createDropdownPage().page, { ...settings, quality: 'high' }, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );
  });

  it('aborts runGeneration with UI_SETTING_FAILED before clickGenerateButton when agentMode or settings fail', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-flow-'));
    try {
      // 1) agentMode fails verification (button stays false when true requested)
      const badAgentPage = createFlowSettingsMockPage({ agentFound: true, agentPressed: false, agentSticky: true });
      await assert.rejects(
        () =>
          runGeneration({
            type: 'video',
            prompt: 'Test video',
            modelId: 'veo-3.1-lite',
            aspectRatio: '16:9',
            quality: '720p',
            count: 1,
            duration: 8,
            audio: false,
            agentMode: true,
            humanize: false,
            confirmCredits: true,
            outputDir: outDir,
            connect: async () => ({ page: badAgentPage, disconnect: async () => {} })
          }),
        (err) => err.code === 'UI_SETTING_FAILED'
      );
      assert.equal(badAgentPage._state.generateClicked, false);

      // 2) settings trigger hidden -> aborts before generate
      const hiddenTriggerPage = createFlowSettingsMockPage({ triggerVisible: false, agentFound: true, agentPressed: false });
      await assert.rejects(
        () =>
          runGeneration({
            type: 'video',
            prompt: 'Test video',
            modelId: 'veo-3.1-lite',
            aspectRatio: '16:9',
            quality: '720p',
            count: 1,
            duration: 8,
            audio: false,
            agentMode: false,
            humanize: false,
            confirmCredits: true,
            outputDir: outDir,
            connect: async () => ({ page: hiddenTriggerPage, disconnect: async () => {} })
          }),
        (err) => err.code === 'UI_SETTING_FAILED'
      );
      assert.equal(hiddenTriggerPage._state.generateClicked, false);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('verifies Music toggleInstrumental & selectMusicModel and aborts runMusicGeneration before clickMusicGenerate on failure', async () => {
    const human = createHumanizer({ enabled: false });

    function createMusicMockPage(overrides = {}) {
      const state = {
        instrumentalVisible: overrides.instrumentalVisible ?? true,
        instrumentalChecked: overrides.instrumentalChecked ?? false,
        instrumentalSticky: overrides.instrumentalSticky ?? false,
        instrumentalClickError: overrides.instrumentalClickError ?? null,
        dropdownVisible: overrides.dropdownVisible ?? true,
        modelLabel: overrides.modelLabel ?? 'Lyria 3.5',
        modelOptions: overrides.modelOptions ?? ['Lyria 3.5', 'Lyria 3 Pro'],
        modelSticky: overrides.modelSticky ?? false,
        modelClickError: overrides.modelClickError ?? null,
        generateClicked: false
      };

      const toggleLoc = createMockLocator({
        visible: state.instrumentalVisible,
        attrs: { 'aria-checked': String(Boolean(state.instrumentalChecked)) },
        clickError: state.instrumentalClickError,
        onClick: (s) => {
          if (!state.instrumentalSticky) {
            const next = s.attrs['aria-checked'] !== 'true';
            s.attrs['aria-checked'] = String(next);
          }
        }
      });

      const dropdownLoc = createMockLocator({
        visible: state.dropdownVisible,
        text: state.modelLabel,
        clickError: state.modelClickError,
        innerText: () => state.modelLabel
      });

      const soundBoxLoc = createMockLocator({ visible: true, value: '' });
      const lyricsBoxLoc = createMockLocator({ visible: true, value: '' });
      const generateLoc = createMockLocator({
        visible: true,
        onClick: () => {
          state.generateClicked = true;
        }
      });

      return {
        _state: state,
        url: () => 'https://www.flowmusic.app/',
        keyboard: { async press() {}, async insertText() {} },
        mouse: { async move() {}, async down() {}, async up() {} },
        on() {},
        off() {},
        async evaluate() {
          return {
            email: 'music@example.com',
            credits: 500,
            hasPromptBox: true,
            hasSignInButton: false
          };
        },
        locator(selector) {
          if (selector.includes('Sound description')) return soundBoxLoc;
          if (selector.includes('Toggle instrumental mode')) return toggleLoc;
          if (selector.includes('Lyrics')) return lyricsBoxLoc;
          if (selector.includes('button[aria-label*="Model" i]')) return dropdownLoc;
          if (selector.includes('[role="menuitem"]')) {
            return {
              filter({ hasText }) {
                const match = state.modelOptions.find((lbl) =>
                  hasText instanceof RegExp ? hasText.test(lbl) : lbl.includes(String(hasText))
                );
                if (!match) return createMockLocator({ visible: false });
                return createMockLocator({
                  visible: true,
                  text: match,
                  onClick: () => {
                    if (!state.modelSticky) state.modelLabel = match;
                  }
                });
              }
            };
          }
          if (selector.includes('Generate') || selector.includes('Send message')) return generateLoc;
          return createMockLocator({ visible: false });
        }
      };
    }

    // 1) toggleInstrumental happy path
    const okMusicPage = createMusicMockPage({ instrumentalChecked: false });
    await toggleInstrumental(okMusicPage, true, human);
    assert.equal(await okMusicPage.locator('Toggle instrumental mode').getAttribute('aria-checked'), 'true');

    // 2) toggleInstrumental missing -> UI_SETTING_FAILED
    await assert.rejects(
      () => toggleInstrumental(createMusicMockPage({ instrumentalVisible: false }), true, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 3) toggleInstrumental sticky (fails to change) -> UI_SETTING_FAILED
    await assert.rejects(
      () => toggleInstrumental(createMusicMockPage({ instrumentalChecked: false, instrumentalSticky: true }), true, human),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 4) selectMusicModel happy path
    const modelPage = createMusicMockPage({ modelLabel: 'Lyria 3.5' });
    await selectMusicModel(modelPage, { id: 'lyria-3-pro', displayName: 'Lyria 3 Pro', uiLabels: ['Lyria 3 Pro'] }, human);
    assert.equal(modelPage._state.modelLabel, 'Lyria 3 Pro');

    // 5) selectMusicModel dropdown missing -> UI_SETTING_FAILED
    await assert.rejects(
      () =>
        selectMusicModel(
          createMusicMockPage({ dropdownVisible: false }),
          { id: 'lyria-3-pro', displayName: 'Lyria 3 Pro', uiLabels: ['Lyria 3 Pro'] },
          human
        ),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 6) selectMusicModel label fails to update -> UI_SETTING_FAILED
    await assert.rejects(
      () =>
        selectMusicModel(
          createMusicMockPage({ modelLabel: 'Lyria 3.5', modelSticky: true }),
          { id: 'lyria-3-pro', displayName: 'Lyria 3 Pro', uiLabels: ['Lyria 3 Pro'] },
          human
        ),
      (err) => err.code === 'UI_SETTING_FAILED'
    );

    // 7) runMusicGeneration aborts before clickMusicGenerate when toggleInstrumental or selectMusicModel fails
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-music-'));
    try {
      const badTogglePage = createMusicMockPage({ instrumentalVisible: false });
      await assert.rejects(
        () =>
          runMusicGeneration({
            prompt: 'Synthwave track',
            instrumental: true,
            modelId: 'lyria-3.5',
            humanize: false,
            outputDir: outDir,
            connect: async () => ({ page: badTogglePage, context: {}, disconnect: async () => {} })
          }),
        (err) => err.code === 'UI_SETTING_FAILED'
      );
      assert.equal(badTogglePage._state.generateClicked, false);

      const badModelPage = createMusicMockPage({ modelLabel: 'Lyria 3.5', modelSticky: true });
      await assert.rejects(
        () =>
          runMusicGeneration({
            prompt: 'Orchestral track',
            instrumental: false,
            modelId: 'lyria-3-pro',
            humanize: false,
            confirmCredits: true,
            outputDir: outDir,
            connect: async () => ({ page: badModelPage, context: {}, disconnect: async () => {} })
          }),
        (err) => err.code === 'UI_SETTING_FAILED'
      );
      assert.equal(badModelPage._state.generateClicked, false);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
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
