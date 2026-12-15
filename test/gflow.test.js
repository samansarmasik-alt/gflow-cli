import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig, setConfigKey, writeJsonAtomic } from '../src/config.js';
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
