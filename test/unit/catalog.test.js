import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  closeDb,
  computeSha256,
  createJob,
  deleteAsset,
  exportAssets,
  findDuplicateAsset,
  getAsset,
  getAssetLineage,
  getDb,
  getStats,
  listAssets,
  nextId,
  pruneExpiredAssets,
  recordAsset,
  resolveFileOrAssetId,
  searchAssets,
  updateAssetMeta
} from '../../src/catalog.js';
import { ensureDirs } from '../../src/config.js';

describe('src/catalog.js unit tests', () => {
  let tmpHome;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.GFLOW_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-catalog-'));
    process.env.GFLOW_HOME = tmpHome;
  });

  afterEach(() => {
    closeDb();
    if (prevHome === undefined) {
      delete process.env.GFLOW_HOME;
    } else {
      process.env.GFLOW_HOME = prevHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function writeDummyFile(name, content = 'sample-media-bytes') {
    const { imagesDir } = ensureDirs();
    const filePath = path.join(imagesDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  function seedAsset(overrides = {}) {
    const type = overrides.type || 'image';
    const filePath = overrides.filePath ?? writeDummyFile(`${Date.now()}-${Math.random()}.png`);
    const job = createJob({
      type,
      prompt: overrides.prompt || 'Default prompt',
      model: overrides.model || 'nano-banana',
      aspectRatio: overrides.aspectRatio || '16:9',
      quality: overrides.quality || 'standard',
      count: 1,
      creditsSpent: overrides.creditsSpent ?? 0,
      project: overrides.project ?? null,
      parentId: overrides.parentId ?? null
    });
    return recordAsset({
      jobId: job.id,
      type,
      prompt: overrides.prompt || 'Default prompt',
      negativePrompt: overrides.negativePrompt ?? null,
      model: overrides.model || 'nano-banana',
      aspectRatio: overrides.aspectRatio || '16:9',
      quality: overrides.quality || 'standard',
      duration: overrides.duration ?? null,
      seed: overrides.seed ?? null,
      audio: overrides.audio,
      creditsSpent: overrides.creditsSpent ?? 0,
      filePath,
      parentId: overrides.parentId ?? null,
      refIds: overrides.refIds ?? [],
      project: overrides.project ?? null,
      tags: overrides.tags ?? [],
      favorite: overrides.favorite ?? false,
      notes: overrides.notes ?? null,
      expiresAt: overrides.expiresAt ?? null,
      lyrics: overrides.lyrics ?? null,
      instrumental: overrides.instrumental ?? false,
      createdAt: overrides.createdAt
    });
  }

  it('switches database handles cleanly when GFLOW_HOME changes and generates sequential IDs', () => {
    const db1 = getDb();
    assert.ok(db1);
    assert.equal(nextId('img'), 'img_0001');
    assert.equal(nextId('img'), 'img_0002');

    const altHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-catalog-alt-'));
    try {
      process.env.GFLOW_HOME = altHome;
      const db2 = getDb();
      assert.notEqual(db1, db2);
      assert.equal(nextId('img'), 'img_0001');
    } finally {
      closeDb();
      process.env.GFLOW_HOME = tmpHome;
      fs.rmSync(altHome, { recursive: true, force: true });
    }
  });

  it('computes sha256 for existing files and returns null for missing paths', () => {
    assert.equal(computeSha256(null), null);
    assert.equal(computeSha256(path.join(tmpHome, 'missing.png')), null);
    const file = writeDummyFile('hash-me.png', 'deterministic-content');
    const hash1 = computeSha256(file);
    const hash2 = computeSha256(file);
    assert.equal(hash1.length, 64);
    assert.equal(hash1, hash2);
  });

  it('records assets, detects duplicates, and tracks multi-level parent/child lineage', () => {
    const root = seedAsset({ prompt: 'Root concept', tags: ['v1', 'Hero'] });
    assert.equal(root.id, 'img_0001');
    assert.equal(root.fileExists, true);
    assert.ok(root.sha256);
    assert.deepEqual(root.tags, ['v1', 'hero']);

    const dup = findDuplicateAsset({
      type: 'image',
      prompt: 'Root concept',
      model: 'nano-banana',
      aspectRatio: '16:9',
      quality: 'standard'
    });
    assert.equal(dup?.id, root.id);

    const child = seedAsset({
      type: 'video',
      model: 'veo-3.1-lite',
      prompt: 'Animated root',
      parentId: root.id,
      creditsSpent: 10
    });
    assert.equal(child.id, 'vid_0001');

    const grandchild = seedAsset({
      type: 'music',
      model: 'lyria-3.5',
      aspectRatio: 'audio',
      prompt: 'Soundtrack',
      parentId: child.id,
      instrumental: true,
      lyrics: 'none'
    });
    assert.equal(grandchild.id, 'mus_0001');
    assert.equal(grandchild.instrumental, true);

    const lineage = getAssetLineage(grandchild.id);
    assert.equal(lineage.ancestors.length, 2);
    assert.equal(lineage.ancestors[0].id, child.id);
    assert.equal(lineage.ancestors[1].id, root.id);

    const rootLineage = getAssetLineage(root.id);
    assert.equal(rootLineage.children.length, 1);
    assert.equal(rootLineage.children[0].id, child.id);

    assert.equal(getAssetLineage('img_9999'), null);
  });

  it('lists, filters, searches, updates metadata, exports, computes stats, and deletes assets', () => {
    const a1 = seedAsset({
      prompt: 'Istanbul sunset',
      project: 'travel',
      tags: ['sunset', 'city'],
      favorite: true
    });
    const a2 = seedAsset({
      type: 'video',
      model: 'veo-3.1-fast',
      prompt: 'Cappadocia balloons',
      project: 'travel',
      creditsSpent: 20,
      tags: ['drone']
    });

    assert.equal(listAssets({ type: 'image' }).length, 1);
    assert.equal(listAssets({ project: 'travel' }).length, 2);
    assert.equal(listAssets({ model: 'veo-3.1-fast' }).length, 1);
    assert.equal(listAssets({ jobId: a1.jobId }).length, 1);
    assert.equal(listAssets({ favorite: true }).length, 1);
    assert.equal(listAssets({ tag: 'sunset' }).length, 1);

    assert.equal(searchAssets('Cappadocia').length, 1);
    assert.equal(searchAssets('Cappadocia', { type: 'image' }).length, 0);
    assert.equal(searchAssets('Cappadocia', { type: 'video' }).length, 1);

    const updated = updateAssetMeta(a1.id, {
      addTags: ['featured'],
      removeTags: ['city'],
      note: 'Final pick',
      favorite: false,
      project: 'portfolio'
    });
    assert.deepEqual(updated.tags, ['sunset', 'featured']);
    assert.equal(updated.notes, 'Final pick');
    assert.equal(updated.favorite, false);
    assert.equal(updated.project, 'portfolio');
    assert.equal(updateAssetMeta('img_9999', { note: 'x' }), null);

    const exportDir = path.join(tmpHome, 'export-out');
    const exp = exportAssets({ outDir: exportDir, project: 'portfolio' });
    assert.equal(exp.count, 1);
    assert.ok(fs.existsSync(exp.manifestPath));

    const stats = getStats();
    assert.equal(stats.totalAssets, 2);
    assert.equal(stats.totalImages, 1);
    assert.equal(stats.totalVideos, 1);
    assert.equal(stats.totalCreditsSpent, 20);

    const deleted = deleteAsset(a2.id, { deleteFile: true });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.fileDeleted, true);
    assert.equal(fs.existsSync(a2.filePath), false);
    assert.equal(getAsset(a2.id), null);
    assert.equal(deleteAsset('vid_9999'), null);
  });

  it('resolves catalog IDs and local file paths and throws descriptive errors when missing', () => {
    assert.equal(resolveFileOrAssetId(''), null);

    const asset = seedAsset({ prompt: 'Ref image' });
    const byId = resolveFileOrAssetId(asset.id);
    assert.equal(byId.assetId, asset.id);
    assert.equal(byId.filePath, asset.filePath);

    const byPath = resolveFileOrAssetId(asset.filePath);
    assert.equal(byPath.assetId, null);
    assert.equal(byPath.filePath, path.resolve(asset.filePath));

    assert.throws(() => resolveFileOrAssetId('img_9999'), /bulunamadı/);
    assert.throws(() => resolveFileOrAssetId(path.join(tmpHome, 'nope.png')), /Referans dosya bulunamadı/);

    fs.unlinkSync(asset.filePath);
    assert.throws(() => resolveFileOrAssetId(asset.id), /diskte yok/);
  });

  it('prunes expired unmoved assets while preserving favorites, moved files, and supporting dry-run', () => {
    const now = Date.now();
    const expiredStayed = seedAsset({
      prompt: 'Expired stayed',
      expiresAt: new Date(now - 5_000).toISOString()
    });
    const expiredMoved = seedAsset({
      prompt: 'Expired moved',
      expiresAt: new Date(now - 5_000).toISOString()
    });
    const expiredFav = seedAsset({
      prompt: 'Expired favorite',
      favorite: true,
      expiresAt: new Date(now - 5_000).toISOString()
    });
    const oldAsset = seedAsset({
      prompt: 'Old asset',
      createdAt: new Date(now - 100_000).toISOString()
    });

    const movedTarget = path.join(tmpHome, 'relocated.png');
    fs.renameSync(expiredMoved.filePath, movedTarget);

    // Dry-run matches expiredStayed + oldAsset (when olderThanMs=60_000), skips favorite & moved
    const dry = pruneExpiredAssets({ olderThanMs: 60_000, dryRun: true, nowMs: now });
    assert.equal(dry.matchedCount, 2);
    assert.equal(dry.deletedCount, 0);
    assert.equal(dry.skippedMovedCount, 1);
    assert.ok(fs.existsSync(expiredStayed.filePath));

    // Real prune deletes unmoved expired + old, preserves favorite and moved file
    const real = pruneExpiredAssets({ olderThanMs: 60_000, dryRun: false, nowMs: now });
    assert.equal(real.deletedCount, 2);
    assert.equal(fs.existsSync(expiredStayed.filePath), false);
    assert.equal(fs.existsSync(oldAsset.filePath), false);
    assert.equal(fs.existsSync(expiredFav.filePath), true);
    assert.equal(fs.existsSync(movedTarget), true);

    // includeFavorites=true deletes expired favorite
    const withFav = pruneExpiredAssets({ includeFavorites: true, dryRun: false, nowMs: now });
    assert.equal(withFav.deletedCount, 1);
    assert.equal(fs.existsSync(expiredFav.filePath), false);
  });
});
