import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeDb, findDuplicateAsset } from '../src/catalog.js';
import { createHumanizer } from '../src/humanizer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'gflow.js');

let tmpHome;

function runGflow(args, { expectFail = false } = {}) {
  const env = { ...process.env, GFLOW_HOME: tmpHome, NO_COLOR: '1' };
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
