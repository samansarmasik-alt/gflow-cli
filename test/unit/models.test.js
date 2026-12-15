import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ensureDirs, getPaths } from '../../src/config.js';
import {
  estimateCredits,
  listModels,
  loadCachedModels,
  MODEL_CATALOG,
  normalizeAspectRatio,
  normalizeQuality,
  resolveModel,
  saveCachedModels,
  slugifyModelName
} from '../../src/models.js';

describe('src/models.js unit tests', () => {
  let tmpHome;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.GFLOW_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-models-'));
    process.env.GFLOW_HOME = tmpHome;
  });

  afterEach(() => {
    if (prevHome === undefined) {
      delete process.env.GFLOW_HOME;
    } else {
      process.env.GFLOW_HOME = prevHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('slugifies model names by stripping emojis, punctuation, and surrounding dashes', () => {
    assert.equal(slugifyModelName('🍌 Nano Banana 3!'), 'nano-banana-3');
    assert.equal(slugifyModelName('  Veo 3.1 - Fast  '), 'veo-3.1-fast');
    assert.equal(slugifyModelName(''), '');
    assert.equal(slugifyModelName(null), '');
  });

  it('saves and loads cached models and handles missing or corrupt cache files', () => {
    assert.deepEqual(loadCachedModels(), []);

    ensureDirs();
    const entries = [
      { id: 'nano-banana-next', displayName: 'Nano Banana Next', type: 'image' },
      { id: 'veo-4-preview', displayName: 'Veo 4 Preview', type: 'video' },
      { id: 'lyria-4', displayName: 'Lyria 4', type: 'music' }
    ];
    const cacheFile = saveCachedModels(entries);
    assert.ok(fs.existsSync(cacheFile));
    assert.deepEqual(loadCachedModels(), entries);

    // Non-array payload returns empty array
    fs.writeFileSync(cacheFile, JSON.stringify({ models: 'invalid' }), 'utf8');
    assert.deepEqual(loadCachedModels(), []);

    // Corrupt JSON falls back to empty array
    fs.writeFileSync(cacheFile, '{broken-json', 'utf8');
    assert.deepEqual(loadCachedModels(), []);
  });

  it('lists static and dynamically cached models and filters by type', () => {
    ensureDirs();
    saveCachedModels([
      { id: 'nano-banana', displayName: 'Nano Banana Live UI', type: 'image' },
      { id: 'custom-img', displayName: 'Custom Image', type: 'image' },
      { id: 'custom-vid', displayName: 'Custom Video', type: 'video' },
      { id: 'custom-mus', displayName: 'Custom Music', type: 'music' },
      { id: '', type: 'image' } // malformed entry ignored
    ]);

    const all = listModels();
    assert.ok(all.length >= Object.keys(MODEL_CATALOG).length + 3);

    const existing = all.find((m) => m.id === 'nano-banana');
    assert.equal(existing.liveSeen, true);
    assert.equal(existing.uiLabels[0], 'Nano Banana Live UI');

    const dynImg = all.find((m) => m.id === 'custom-img');
    assert.equal(dynImg.dynamic, true);
    assert.equal(dynImg.baseCredits, 0);

    const dynVid = all.find((m) => m.id === 'custom-vid');
    assert.equal(dynVid.dynamic, true);
    assert.equal(dynVid.baseCredits, 10);

    const dynMus = all.find((m) => m.id === 'custom-mus');
    assert.equal(dynMus.dynamic, true);
    assert.equal(dynMus.baseCredits, 0);

    assert.ok(listModels('image').every((m) => m.type === 'image'));
    assert.ok(listModels('video').every((m) => m.type === 'video'));
    assert.ok(listModels('music').every((m) => m.type === 'music'));
  });

  it('resolves models by id, displayName, alias, and returns null for unknown or empty input', () => {
    assert.equal(resolveModel('nano-banana', 'image')?.id, 'nano-banana');
    assert.equal(resolveModel('Veo 3.1 Fast', 'video')?.id, 'veo-3.1-fast');
    assert.equal(resolveModel('nb3', 'image')?.id, 'nano-banana-3');
    assert.equal(resolveModel('lyria', 'music')?.id, 'lyria-3.5');
    assert.equal(resolveModel('nano-banana', 'video'), null);
    assert.equal(resolveModel('nonexistent-model'), null);
    assert.equal(resolveModel(''), null);
    assert.equal(resolveModel(null), null);
  });

  it('normalizes aspect ratios with aliases, separators, defaults, and rejects invalid values', () => {
    assert.equal(normalizeAspectRatio('16:9', 'image'), '16:9');
    assert.equal(normalizeAspectRatio('4x3', 'image'), '4:3');
    assert.equal(normalizeAspectRatio('3/2', 'image'), '3:2');
    assert.equal(normalizeAspectRatio('square', 'image'), '1:1');
    assert.equal(normalizeAspectRatio('portrait', 'video'), '9:16');
    assert.equal(normalizeAspectRatio('landscape', 'video'), '16:9');
    assert.equal(normalizeAspectRatio(null, 'image'), '16:9');
    assert.equal(normalizeAspectRatio(undefined, 'video'), '16:9');
    assert.equal(normalizeAspectRatio('anything', 'music'), 'audio');

    assert.throws(() => normalizeAspectRatio('4:3', 'video'), /Geçersiz en-boy oranı/);
    assert.throws(() => normalizeAspectRatio('21:9', 'image'), /Geçersiz en-boy oranı/);
  });

  it('normalizes quality values for image, video, and music and rejects invalid values', () => {
    assert.equal(normalizeQuality(null, 'image'), 'standard');
    assert.equal(normalizeQuality('4K', 'image'), '4k');
    assert.equal(normalizeQuality(null, 'video'), '720p');
    assert.equal(normalizeQuality('1080P', 'video'), '1080p');
    assert.equal(normalizeQuality(null, 'music'), 'standard');
    assert.equal(normalizeQuality('HIGH', 'music'), 'high');

    assert.throws(() => normalizeQuality('8k', 'image'), /Geçersiz kalite/);
    assert.throws(() => normalizeQuality('standard', 'video'), /Geçersiz kalite/);
    assert.throws(() => normalizeQuality('4k', 'music'), /Geçersiz kalite/);
  });

  it('estimates credits accurately for image, fixed video, per-second video, and music models', () => {
    const freeImg = estimateCredits({ type: 'image', modelId: 'nano-banana', quality: 'standard', count: 2 });
    assert.equal(freeImg.estimatedTotalCredits, 0);
    assert.equal(freeImg.isFree, true);
    assert.equal(freeImg.requiresConfirmation, false);
    assert.equal(freeImg.duration, null);

    const paidImg = estimateCredits({ type: 'image', modelId: 'nano-banana', quality: '4k', count: 4 });
    assert.equal(paidImg.count, 4);
    assert.equal(paidImg.estimatedTotalCredits, 20);
    assert.equal(paidImg.isFree, false);
    assert.equal(paidImg.requiresConfirmation, true);

    assert.throws(
      () => estimateCredits({ type: 'image', modelId: 'nano-banana', quality: '4k', count: 10 }),
      /Adet/
    );

    const fixedVid = estimateCredits({ type: 'video', modelId: 'veo-3.1-lite', quality: '1080p', count: 2 });
    assert.equal(fixedVid.creditsPerItem, 20);
    assert.equal(fixedVid.estimatedTotalCredits, 40);
    assert.equal(fixedVid.requiresConfirmation, true);

    const perSecVid = estimateCredits({
      type: 'video',
      modelId: 'omni-flash-1.2',
      quality: '720p',
      count: 2,
      duration: 8
    });
    assert.equal(perSecVid.creditsPerItem, 24);
    assert.equal(perSecVid.estimatedTotalCredits, 48);
    assert.match(perSecVid.formula, /3 kredi\/sn x 8sn x 2 klip/);

    const freeMusic = estimateCredits({ type: 'music', modelId: 'lyria-3.5', quality: 'standard', duration: 60 });
    assert.equal(freeMusic.estimatedTotalCredits, 0);
    assert.equal(freeMusic.requiresConfirmation, false);
    assert.equal(freeMusic.duration, 60);

    const paidMusic = estimateCredits({ type: 'music', modelId: 'lyria-3-pro', quality: 'high', count: 2 });
    assert.equal(paidMusic.estimatedTotalCredits, 20);
    assert.equal(paidMusic.requiresConfirmation, true);

    assert.throws(
      () => estimateCredits({ type: 'image', modelId: 'unknown-model', quality: 'standard' }),
      /Bilinmeyen image modeli/
    );

    // Ensure cache file path stays under isolated tmpHome
    assert.ok(getPaths().modelsCacheFile.startsWith(tmpHome));
  });
});
