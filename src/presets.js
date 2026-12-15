import fs from 'node:fs';
import { ensureDirs, writeJsonAtomic } from './config.js';

const RESERVED_PRESET_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const BUILTIN_PRESETS = {
  'youtube-thumb': {
    name: 'youtube-thumb',
    builtin: true,
    type: 'image',
    model: 'nano-banana-pro',
    aspect: '16:9',
    quality: 'high',
    count: 2,
    promptSuffix:
      'vibrant high-contrast YouTube thumbnail composition, dramatic studio rim lighting, sharp focal subject, clean readable background',
    negative: 'blurry, cluttered text, watermark, low resolution',
    tags: ['youtube', 'thumbnail']
  },
  'product-studio': {
    name: 'product-studio',
    builtin: true,
    type: 'image',
    model: 'nano-banana-pro',
    aspect: '1:1',
    quality: 'high',
    count: 2,
    promptSuffix:
      'commercial studio product photography, softbox lighting, subtle contact shadow, clean minimalist backdrop, 85mm lens, hyper sharp',
    negative: 'clutter, watermark, text overlay, distorted geometry',
    tags: ['product', 'studio']
  },
  cinematic: {
    name: 'cinematic',
    builtin: true,
    type: 'image',
    model: 'nano-banana-pro',
    aspect: '16:9',
    quality: 'high',
    count: 1,
    promptSuffix:
      'cinematic anamorphic film still, 35mm subtle grain, atmospheric volumetric lighting, shallow depth of field, movie color grading',
    negative: 'cartoon, oversaturated, plastic skin, watermark',
    tags: ['cinematic']
  },
  shorts: {
    name: 'shorts',
    builtin: true,
    type: 'image',
    model: 'nano-banana',
    aspect: '9:16',
    quality: 'high',
    count: 2,
    promptSuffix:
      'vertical 9:16 mobile-first visual composition, crisp subject separation, vibrant modern lighting',
    negative: 'horizontal crop, blurry, watermark',
    tags: ['shorts', 'vertical']
  },
  'character-sheet': {
    name: 'character-sheet',
    builtin: true,
    type: 'image',
    model: 'nano-banana-pro',
    aspect: '16:9',
    quality: 'high',
    count: 1,
    promptSuffix:
      'character design reference sheet showing front view, side profile, and 3/4 view of the exact same character side by side on a clean neutral studio background, consistent outfit and facial features',
    negative: 'inconsistent face, cropped head, busy background, text labels',
    tags: ['character', 'reference-sheet']
  },
  'ui-icon': {
    name: 'ui-icon',
    builtin: true,
    type: 'image',
    model: 'nano-banana',
    aspect: '1:1',
    quality: 'standard',
    count: 2,
    promptSuffix:
      'minimalist modern app icon design, centered balanced geometry, crisp edges, high contrast, subtle depth',
    negative: 'photographic noise, tiny unreadable text, busy background',
    tags: ['ui', 'icon']
  },
  // --- MUSIC PRESETS ---
  'lofi-beats': {
    name: 'lofi-beats',
    builtin: true,
    type: 'music',
    model: 'lyria-3.5',
    quality: 'standard',
    count: 1,
    promptSuffix:
      'warm lo-fi hip hop chillhop beat, dusty vinyl crackle, mellow Rhodes electric piano, boom-bap drums, 80 BPM',
    tags: ['music', 'lofi', 'chill']
  },
  'cinematic-score': {
    name: 'cinematic-score',
    builtin: true,
    type: 'music',
    model: 'lyria-3.5',
    quality: 'standard',
    count: 1,
    promptSuffix:
      'epic orchestral film score, sweeping strings, deep brass swells, emotional crescendo, wide concert hall reverb',
    tags: ['music', 'cinematic', 'orchestral']
  },
  synthwave: {
    name: 'synthwave',
    builtin: true,
    type: 'music',
    model: 'lyria-3.5',
    quality: 'standard',
    count: 1,
    promptSuffix:
      '80s retro synthwave, analog Juno pads, punchy gated snare, driving arpeggiated bassline, neon night drive',
    tags: ['music', 'synthwave', 'retro']
  },
  'ambient-focus': {
    name: 'ambient-focus',
    builtin: true,
    type: 'music',
    model: 'lyria-3.5',
    quality: 'standard',
    count: 1,
    promptSuffix:
      'deep ambient focus soundscape, soft evolving granular pads, gentle harmonic textures, no harsh percussion',
    tags: ['music', 'ambient', 'focus']
  },
  'podcast-intro': {
    name: 'podcast-intro',
    builtin: true,
    type: 'music',
    model: 'lyria-3-clip',
    quality: 'standard',
    count: 1,
    promptSuffix:
      'upbeat modern tech podcast intro jingle, clean acoustic guitar and subtle synth groove, crisp broadcast mix',
    tags: ['music', 'podcast', 'jingle']
  }
};

function loadUserPresets() {
  const { presetsFile } = ensureDirs();
  if (!fs.existsSync(presetsFile)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(presetsFile, 'utf8'));
  } catch (err) {
    throw new Error(`Preset dosyası okunamadı (${presetsFile}): ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Preset dosyası geçersiz (${presetsFile}): kök değer bir JSON nesnesi olmalıdır.`);
  }
  return parsed;
}

function saveUserPresets(map) {
  const { presetsFile } = ensureDirs();
  writeJsonAtomic(presetsFile, map);
}

export function listPresets() {
  const user = loadUserPresets();
  const merged = { ...BUILTIN_PRESETS };
  for (const [k, v] of Object.entries(user)) {
    if (RESERVED_PRESET_KEYS.has(k)) continue;
    merged[k] = { ...v, name: k, builtin: false };
  }
  return Object.values(merged);
}

export function getPreset(name) {
  if (!name) return null;
  const key = String(name).trim().toLowerCase();
  const user = loadUserPresets();
  if (Object.hasOwn(user, key)) return { ...user[key], name: key, builtin: false };
  if (Object.hasOwn(BUILTIN_PRESETS, key)) return { ...BUILTIN_PRESETS[key] };
  return null;
}

export function savePreset(name, spec) {
  const key = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-');
  if (!key || RESERVED_PRESET_KEYS.has(key)) throw new Error('Geçersiz preset adı.');

  const user = loadUserPresets();
  const entry = {
    name: key,
    type: spec.type || 'image',
    model: spec.model || null,
    aspect: spec.aspect || null,
    quality: spec.quality || null,
    count: spec.count ? Number(spec.count) : null,
    promptPrefix: spec.promptPrefix || null,
    promptSuffix: spec.promptSuffix || null,
    negative: spec.negative || null,
    project: spec.project || null,
    tags: Array.isArray(spec.tags)
      ? spec.tags
      : spec.tags
        ? String(spec.tags).split(',').map((t) => t.trim()).filter(Boolean)
        : []
  };

  user[key] = entry;
  saveUserPresets(user);
  return { ...entry, builtin: false };
}

export function deletePreset(name) {
  const key = String(name || '').trim().toLowerCase();
  const user = loadUserPresets();
  if (!Object.hasOwn(user, key)) {
    if (Object.hasOwn(BUILTIN_PRESETS, key)) {
      throw new Error(`"${key}" yerleşik bir presettir, silinemez (üzerine kaydederek özelleştirebilirsiniz).`);
    }
    return false;
  }
  delete user[key];
  saveUserPresets(user);
  return true;
}

export function applyPresetToOptions(opts, preset) {
  if (!preset) return opts;
  const merged = { ...opts };

  if (!merged.model && preset.model) merged.model = preset.model;
  if (!merged.aspect && preset.aspect) merged.aspect = preset.aspect;
  if (!merged.quality && preset.quality) merged.quality = preset.quality;
  if (merged.count === undefined && preset.count) merged.count = preset.count;
  if (!merged.negative && preset.negative) merged.negative = preset.negative;
  if (!merged.project && preset.project) merged.project = preset.project;

  const basePrompt = String(merged.prompt || '').trim();
  const parts = [];
  if (preset.promptPrefix) parts.push(preset.promptPrefix.trim());
  if (basePrompt) parts.push(basePrompt);
  if (preset.promptSuffix) parts.push(preset.promptSuffix.trim());
  merged.prompt = parts.join(', ');

  const presetTags = Array.isArray(preset.tags) ? preset.tags : [];
  const cliTags = merged.tag
    ? String(merged.tag).split(',').map((t) => t.trim()).filter(Boolean)
    : [];
  const combinedTags = [...new Set([...presetTags, ...cliTags])];
  if (combinedTags.length) merged.tag = combinedTags.join(',');

  return merged;
}
