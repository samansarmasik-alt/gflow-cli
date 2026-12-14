import fs from 'node:fs';
import { getPaths } from './config.js';

/**
 * Google Flow model kataloğu, doğrulama ve kredi hesaplama motoru.
 * Not: Google Flow kredi politikaları zamanla değişebilir; bu tablo
 * güvenli tahmin + doğrulama içindir. Canlı oturumda gerçek kredi
 * değeri DOM'dan da okunur.
 */

export const IMAGE_ASPECT_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'];
export const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1'];

export const IMAGE_QUALITIES = ['low', 'standard', 'medium', 'high', '1k', '2k', '4k'];
export const VIDEO_QUALITIES = ['360p', '720p', '1080p', '4k'];
export const MUSIC_QUALITIES = ['standard', 'high'];

export const MODEL_CATALOG = {
  // --- IMAGE MODELS ---
  'nano-banana': {
    id: 'nano-banana',
    displayName: 'Nano Banana',
    aliases: ['nano', 'nb', 'banana', 'free', 'auto'],
    type: 'image',
    uiLabels: ['Nano Banana', 'Nano Banana 2', 'Imagen'],
    baseCredits: 0,
    qualityMultiplier: { standard: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'Ücretsiz / 0 kredi hızlı fotoğraf üretimi (4K upscale hariç).'
  },
  'nano-banana-2.1': {
    id: 'nano-banana-2.1',
    displayName: 'Nano Banana 2.1',
    aliases: ['2.1', 'nb-2.1', 'nb2.1', 'banana-2.1', 'nanobanana-2.1'],
    type: 'image',
    uiLabels: ['Nano Banana 2.1'],
    baseCredits: 0,
    qualityMultiplier: { low: 0, standard: 0, medium: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'Google Flow Nano Banana 2.1 modeli (0 kredi / ücretsiz, 4K upscale hariç).'
  },
  'nano-banana-2-lite': {
    id: 'nano-banana-2-lite',
    displayName: 'Nano Banana 2 Lite',
    aliases: ['nb2-lite', '2-lite', 'banana-2-lite'],
    type: 'image',
    uiLabels: ['Nano Banana 2 Lite'],
    baseCredits: 0,
    qualityMultiplier: { low: 0, standard: 0, medium: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'Hızlı hafif Nano Banana 2 Lite modeli (0 kredi / ücretsiz).'
  },
  'nano-banana-3': {
    id: 'nano-banana-3',
    displayName: 'Nano Banana 3',
    aliases: ['nb3', 'nb-3', 'nano-3', 'banana-3', '3'],
    type: 'image',
    uiLabels: ['Nano Banana 3'],
    baseCredits: 0,
    qualityMultiplier: { low: 0, standard: 0, medium: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'En güncel Google Flow Nano Banana 3 modeli (0 kredi / ücretsiz, 4K upscale hariç).'
  },
  'nano-banana-pro': {
    id: 'nano-banana-pro',
    displayName: 'Nano Banana Pro',
    aliases: ['nb-pro', 'banana-pro', 'pro'],
    type: 'image',
    uiLabels: ['Nano Banana Pro'],
    baseCredits: 0,
    qualityMultiplier: { standard: 0, high: 0, '1k': 0, '2k': 2, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'Yüksek detay, tipografi ve tutarlılık odaklı fotoğraf modeli.'
  },
  'imagen-4': {
    id: 'imagen-4',
    displayName: 'Imagen 4',
    aliases: ['imagen', 'imagen4', 'img4'],
    type: 'image',
    uiLabels: ['Imagen 4', 'Imagen 3', 'Imagen'],
    baseCredits: 0,
    qualityMultiplier: { standard: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
    aspectRatios: IMAGE_ASPECT_RATIOS,
    maxCount: 4,
    notes: 'Fotogerçekçi Google Imagen serisi.'
  },

  // --- VIDEO MODELS ---
  'veo-3.1-lite': {
    id: 'veo-3.1-lite',
    displayName: 'Veo 3.1 Lite',
    aliases: ['veo', 'veo-lite', 'veo3', 'lite'],
    type: 'video',
    uiLabels: ['Veo 3.1 Lite', 'Veo 3.1 - Lite', 'Veo Lite'],
    baseCredits: 10,
    perSecond: false,
    qualityCredits: { '360p': 5, '720p': 10, '1080p': 20, '4k': 40 },
    aspectRatios: VIDEO_ASPECT_RATIOS,
    durations: [5, 8],
    maxCount: 4,
    supportsAudio: true,
    notes: 'Standart 720p video modeli (~10 kredi / klip).'
  },
  'veo-3.1-fast': {
    id: 'veo-3.1-fast',
    displayName: 'Veo 3.1 Fast',
    aliases: ['veo-fast', 'fast'],
    type: 'video',
    uiLabels: ['Veo 3.1 - Fast', 'Veo 3.1 Fast', 'Veo Fast'],
    baseCredits: 20,
    perSecond: false,
    qualityCredits: { '360p': 10, '720p': 20, '1080p': 30, '4k': 50 },
    aspectRatios: VIDEO_ASPECT_RATIOS,
    durations: [5, 8],
    maxCount: 4,
    supportsAudio: true,
    notes: 'Hızlı yüksek kaliteli Veo modeli (~20 kredi / klip).'
  },
  'veo-3.1-quality': {
    id: 'veo-3.1-quality',
    displayName: 'Veo 3.1 Quality',
    aliases: ['veo-quality', 'quality', 'veo-hq'],
    type: 'video',
    uiLabels: ['Veo 3.1 - Quality', 'Veo 3.1 Quality', 'Veo Quality'],
    baseCredits: 100,
    perSecond: false,
    qualityCredits: { '360p': 50, '720p': 100, '1080p': 100, '4k': 150 },
    aspectRatios: VIDEO_ASPECT_RATIOS,
    durations: [5, 8],
    maxCount: 4,
    supportsAudio: true,
    notes: 'Sinematik en yüksek kalite (~100 kredi / klip).'
  },
  'omni-flash-1.2': {
    id: 'omni-flash-1.2',
    displayName: 'Omni Flash 1.2',
    aliases: ['omni', 'omni-flash', 'omni-1.2-flash', 'flash'],
    type: 'video',
    uiLabels: ['Omni 1.2 Flash', 'Omni Flash 1.2', 'Omni Flash'],
    baseCredits: 3,
    perSecond: true,
    qualityCreditsPerSec: { '360p': 1, '720p': 3, '1080p': 5, '4k': 10 },
    aspectRatios: VIDEO_ASPECT_RATIOS,
    durations: [3, 5, 8, 10],
    maxCount: 4,
    supportsAudio: true,
    notes: 'Süre bazlı kredi (360p: 1 kredi/sn, 720p: 3 kredi/sn).'
  },

  // --- MUSIC MODELS ---
  'lyria-3.5': {
    id: 'lyria-3.5',
    displayName: 'Lyria 3.5',
    aliases: ['lyria', 'lyria3.5', 'lyria3', 'music', 'auto'],
    type: 'music',
    uiLabels: ['Lyria 3.5', 'Lyria 3', 'Lyria'],
    baseCredits: 0,
    qualityMultiplier: { standard: 0, high: 0 },
    durations: [30, 60, 120, 180],
    maxCount: 4,
    supportsLyrics: true,
    supportsInstrumental: true,
    notes: 'Google Flow Music tam şarkı / enstrümantal üretim modeli (0 kredi / ücretsiz).'
  },
  'lyria-3-clip': {
    id: 'lyria-3-clip',
    displayName: 'Lyria 3 Clip',
    aliases: ['clip', 'lyria-clip', 'loop'],
    type: 'music',
    uiLabels: ['Lyria 3 Clip', 'MusicFX', 'Clip'],
    baseCredits: 0,
    qualityMultiplier: { standard: 0, high: 0 },
    durations: [30],
    maxCount: 4,
    supportsLyrics: true,
    supportsInstrumental: true,
    notes: '30 saniyelik hızlı loop ve konsept müzik klibi (0 kredi / ücretsiz).'
  },
  'lyria-3-pro': {
    id: 'lyria-3-pro',
    displayName: 'Lyria 3 Pro',
    aliases: ['lyria-pro', 'music-pro'],
    type: 'music',
    uiLabels: ['Lyria 3 Pro', 'Lyria Pro'],
    baseCredits: 5,
    qualityMultiplier: { standard: 5, high: 10 },
    durations: [60, 120, 180],
    maxCount: 4,
    supportsLyrics: true,
    supportsInstrumental: true,
    notes: 'Yüksek stüdyo kalitesi Lyria Pro modeli (~5-10 kredi).'
  }
};

export function slugifyModelName(label) {
  return String(label || '')
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function loadCachedModels() {
  try {
    const { modelsCacheFile } = getPaths();
    if (!fs.existsSync(modelsCacheFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(modelsCacheFile, 'utf8'));
    return Array.isArray(parsed?.models) ? parsed.models : [];
  } catch {
    return [];
  }
}

export function saveCachedModels(entries) {
  const { modelsCacheFile } = getPaths();
  const payload = {
    syncedAt: new Date().toISOString(),
    models: entries
  };
  const tmp = `${modelsCacheFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, modelsCacheFile);
  return modelsCacheFile;
}

export function listModels(type = null) {
  const map = new Map();
  for (const m of Object.values(MODEL_CATALOG)) {
    map.set(m.id, { ...m, uiLabels: [...(m.uiLabels || [])], aliases: [...(m.aliases || [])] });
  }

  for (const cached of loadCachedModels()) {
    if (!cached?.id || !cached?.type) continue;
    if (map.has(cached.id)) {
      const existing = map.get(cached.id);
      if (cached.displayName && !existing.uiLabels.includes(cached.displayName)) {
        existing.uiLabels.unshift(cached.displayName);
      }
      existing.liveSeen = true;
    } else {
      const isVideo = cached.type === 'video';
      const isMusic = cached.type === 'music';
      map.set(cached.id, {
        id: cached.id,
        displayName: cached.displayName || cached.id,
        aliases: cached.aliases || [],
        type: cached.type,
        uiLabels: [cached.displayName || cached.id],
        baseCredits: isVideo ? 10 : 0,
        ...(isVideo
          ? {
              perSecond: false,
              qualityCredits: { '360p': 5, '720p': 10, '1080p': 20, '4k': 40 },
              aspectRatios: VIDEO_ASPECT_RATIOS,
              durations: [5, 8]
            }
          : isMusic
            ? { qualityMultiplier: { standard: 0, high: 0 }, durations: [30, 60, 120] }
            : {
                qualityMultiplier: { low: 0, standard: 0, medium: 0, high: 0, '1k': 0, '2k': 0, '4k': 5 },
                aspectRatios: IMAGE_ASPECT_RATIOS
              }),
        maxCount: 4,
        dynamic: true,
        liveSeen: true,
        notes: 'Canlı Google Flow sayfasından otomatik keşfedilen model.'
      });
    }
  }

  return [...map.values()].filter((m) => !type || m.type === type);
}

export function resolveModel(nameOrAlias, expectedType = null) {
  if (!nameOrAlias) return null;
  const needle = String(nameOrAlias).trim().toLowerCase();

  for (const model of listModels(expectedType)) {
    if (
      model.id === needle ||
      model.displayName.toLowerCase() === needle ||
      (model.aliases && model.aliases.includes(needle))
    ) {
      return model;
    }
  }
  return null;
}

export function normalizeAspectRatio(aspect, type) {
  if (type === 'music') return 'audio';
  const allowed = type === 'video' ? VIDEO_ASPECT_RATIOS : IMAGE_ASPECT_RATIOS;
  const cleaned = String(aspect || (type === 'video' ? '16:9' : '16:9'))
    .trim()
    .toLowerCase()
    .replace('x', ':')
    .replace('/', ':');

  const aliases = {
    square: '1:1',
    kare: '1:1',
    landscape: '16:9',
    yatay: '16:9',
    wide: '16:9',
    portrait: '9:16',
    dikey: '9:16',
    vertical: '9:16',
    classic: '4:3',
    photo: '3:2'
  };

  const resolved = aliases[cleaned] || cleaned;
  if (!allowed.includes(resolved)) {
    throw new Error(
      `Geçersiz en-boy oranı (${type}): "${aspect}". Desteklenenler: ${allowed.join(', ')}`
    );
  }
  return resolved;
}

export function normalizeQuality(quality, type) {
  const allowed =
    type === 'video' ? VIDEO_QUALITIES : type === 'music' ? MUSIC_QUALITIES : IMAGE_QUALITIES;
  const cleaned = String(
    quality || (type === 'video' ? '720p' : 'standard')
  )
    .trim()
    .toLowerCase();

  if (!allowed.includes(cleaned)) {
    throw new Error(
      `Geçersiz kalite (${type}): "${quality}". Desteklenenler: ${allowed.join(', ')}`
    );
  }
  return cleaned;
}

export function estimateCredits({ type, modelId, quality, count = 1, duration }) {
  const model = resolveModel(modelId, type || null);
  if (!model) {
    const modelDesc = type ? `${type} modeli` : 'model';
    throw new Error(`Bilinmeyen ${modelDesc}: "${modelId}". Listelemek için: gflow models`);
  }

  const resolvedType = model.type;
  const maxCount = model.maxCount || 4;
  const safeCount =
    count === null || count === '' || typeof count === 'boolean' ? NaN : Number(count);
  if (!Number.isFinite(safeCount) || !Number.isInteger(safeCount) || safeCount < 1 || safeCount > maxCount) {
    throw new Error(`Adet (--count) 1 ile ${maxCount} arasında tam sayı olmalıdır.`);
  }

  const safeQuality = normalizeQuality(quality, resolvedType);

  let safeDuration = null;
  if (resolvedType === 'video' || resolvedType === 'music') {
    const defaultDuration = resolvedType === 'music' ? 60 : 5;
    const rawDuration = duration === undefined || duration === null ? defaultDuration : duration;
    const parsedDuration =
      rawDuration === '' || typeof rawDuration === 'boolean' ? NaN : Number(rawDuration);
    if (resolvedType === 'video' && (!Number.isFinite(parsedDuration) || parsedDuration < 1 || parsedDuration > 15)) {
      throw new Error('Video süresi (--duration) 1 ile 15 saniye arasında olmalıdır.');
    }
    if (resolvedType === 'music' && (!Number.isFinite(parsedDuration) || parsedDuration < 5 || parsedDuration > 300)) {
      throw new Error('Müzik süresi (--duration) 5 ile 300 saniye arasında olmalıdır.');
    }
    safeDuration = parsedDuration;
  }

  let perItem = 0;
  let formula = '';

  if (resolvedType === 'image' || resolvedType === 'music') {
    const qCost = model.qualityMultiplier?.[safeQuality] ?? model.baseCredits;
    perItem = qCost;
    formula = perItem === 0
      ? `0 kredi (${model.displayName} / ${safeQuality})`
      : `${perItem} kredi x ${safeCount} adet`;
  } else {
    if (model.perSecond) {
      const rate = model.qualityCreditsPerSec?.[safeQuality] ?? model.baseCredits;
      perItem = rate * safeDuration;
      formula = `${rate} kredi/sn x ${safeDuration}sn x ${safeCount} klip`;
    } else {
      perItem = model.qualityCredits?.[safeQuality] ?? model.baseCredits;
      formula = `${perItem} kredi x ${safeCount} klip (${safeQuality})`;
    }
  }

  const total = perItem * safeCount;
  return {
    model: model.id,
    displayName: model.displayName,
    type: resolvedType,
    quality: safeQuality,
    count: safeCount,
    duration: safeDuration,
    creditsPerItem: perItem,
    estimatedTotalCredits: total,
    isFree: total === 0,
    requiresConfirmation: resolvedType === 'video' || total > 0,
    formula
  };
}
