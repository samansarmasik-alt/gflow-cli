import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ensureDirs, getPaths } from '../../src/config.js';
import {
  applyPresetToOptions,
  BUILTIN_PRESETS,
  deletePreset,
  getPreset,
  listPresets,
  savePreset
} from '../../src/presets.js';

describe('src/presets.js unit tests', () => {
  let tmpHome;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.GFLOW_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-presets-'));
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

  it('lists built-in presets and merges user presets on top', () => {
    const initial = listPresets();
    assert.equal(initial.length, Object.keys(BUILTIN_PRESETS).length);
    assert.ok(initial.every((p) => p.builtin === true));

    savePreset('custom-brand', {
      model: 'nano-banana-pro',
      aspect: '1:1',
      quality: 'high',
      count: '2',
      promptSuffix: 'minimalist lighting',
      tags: 'brand, hero'
    });

    const merged = listPresets();
    assert.equal(merged.length, Object.keys(BUILTIN_PRESETS).length + 1);
    const custom = merged.find((p) => p.name === 'custom-brand');
    assert.equal(custom.builtin, false);
    assert.equal(custom.count, 2);
    assert.deepEqual(custom.tags, ['brand', 'hero']);
  });

  it('retrieves built-in and user presets case-insensitively and returns null for missing names', () => {
    assert.equal(getPreset(null), null);
    assert.equal(getPreset(''), null);
    assert.equal(getPreset('does-not-exist'), null);

    const builtin = getPreset('YouTube-Thumb');
    assert.equal(builtin.name, 'youtube-thumb');
    assert.equal(builtin.builtin, true);

    savePreset('youtube-thumb', { model: 'imagen-4', tags: ['override'] });
    const overridden = getPreset('youtube-thumb');
    assert.equal(overridden.builtin, false);
    assert.equal(overridden.model, 'imagen-4');
    assert.deepEqual(overridden.tags, ['override']);
  });

  it('sanitizes preset names, supports array tags, and rejects empty names', () => {
    const saved = savePreset('My Brand!! 2026', {
      type: 'video',
      model: 'veo-3.1-lite',
      tags: ['promo', 'launch']
    });
    assert.equal(saved.name, 'my-brand---2026');
    assert.equal(saved.type, 'video');
    assert.deepEqual(saved.tags, ['promo', 'launch']);

    assert.throws(() => savePreset('   ', {}), /Geçersiz preset adı/);
  });

  it('deletes custom presets, returns false for unknown names, and blocks deleting built-ins', () => {
    assert.equal(deletePreset('nonexistent'), false);
    assert.throws(() => deletePreset('cinematic'), /yerleşik bir presettir/);

    savePreset('temp-style', { model: 'nano-banana' });
    assert.equal(deletePreset('temp-style'), true);
    assert.equal(getPreset('temp-style'), null);
  });

  it('rejects invalid JSON in presets.json without silently discarding it', () => {
    ensureDirs();
    const presetsFile = getPaths().presetsFile;
    fs.writeFileSync(presetsFile, '{invalid', 'utf8');
    assert.throws(() => listPresets(), /Preset dosyası okunamadı/);
    assert.throws(() => getPreset('cinematic'), /Preset dosyası okunamadı/);
    assert.equal(fs.readFileSync(presetsFile, 'utf8'), '{invalid');
  });

  it('applies preset defaults, joins prompt prefix/suffix, and deduplicates tags without overriding CLI flags', () => {
    const baseOpts = { prompt: 'Titanium watch' };
    assert.deepEqual(applyPresetToOptions(baseOpts, null), baseOpts);

    const preset = {
      model: 'nano-banana-pro',
      aspect: '1:1',
      quality: 'high',
      count: 2,
      negative: 'blurry',
      project: 'brand',
      promptPrefix: 'studio macro shot',
      promptSuffix: 'soft rim light',
      tags: ['studio', 'watch']
    };

    const applied = applyPresetToOptions(
      {
        prompt: 'Titanium watch',
        aspect: '16:9', // explicit CLI override kept
        tag: 'watch, hero'
      },
      preset
    );

    assert.equal(applied.model, 'nano-banana-pro');
    assert.equal(applied.aspect, '16:9');
    assert.equal(applied.quality, 'high');
    assert.equal(applied.count, 2);
    assert.equal(applied.negative, 'blurry');
    assert.equal(applied.project, 'brand');
    assert.equal(applied.prompt, 'studio macro shot, Titanium watch, soft rim light');
    assert.equal(applied.tag, 'studio,watch,hero');
  });
});
