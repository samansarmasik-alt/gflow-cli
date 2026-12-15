import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  flowUrl: 'https://flow.google.com',
  fallbackUrls: ['https://labs.google/fx/tools/flow'],
  musicUrl: 'https://www.flowmusic.app',
  musicFallbackUrls: ['https://flowmusic.google', 'https://labs.google/fx/tools/music-fx'],
  cdpPort: 9222,
  chromePath: null, // auto-detected if null
  headless: true, // varsayılan arka planda görünmez; --headed ile görünür açılır
  keepBrowserAlive: false, // varsayılan: headless Chrome iş bitince otomatik kapanır
  humanize: true, // varsayılan insansı fare/klavye hareketleri (her çalışmada rastgele seed)
  defaultAgentMode: false, // varsayılan KAPALI; --agent-mode ile açılır
  autoDismissModals: true, // güncelleme / yenilikler ekranlarını otomatik kapat
  autoSyncModels: true, // girişte ve 24 saatte bir canlı modelleri otomatik senkronize et
  autoPruneEnabled: false, // varsayılan KAPALI; açılırsa taşınmayan eski dosyaları siler
  autoPruneAfterHours: 168, // 7 gün (sadece autoPruneEnabled=true ise uygulanır)
  defaultImageModel: 'nano-banana',
  defaultVideoModel: 'veo-3.1-lite',
  defaultMusicModel: 'lyria-3.5',
  defaultImageAspect: '16:9',
  defaultVideoAspect: '16:9',
  defaultImageQuality: 'standard',
  defaultVideoQuality: '720p',
  defaultMusicQuality: 'standard',
  defaultImageCount: 1,
  defaultVideoDuration: 5,
  defaultMusicDuration: 60,
  generationTimeoutMs: 180_000,
  videoTimeoutMs: 360_000,
  musicTimeoutMs: 240_000,
  autoDownload: true,
  outputDir: null // defaults to <home>/outputs
};

export function validateCdpPort(port) {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Geçersiz cdpPort değeri: ${JSON.stringify(port)}. 1 ile 65535 arasında bir tam sayı olmalıdır.`
    );
  }
  return port;
}

export function getTypeDefaults(type, cfg = DEFAULT_CONFIG) {
  if (type === 'video') {
    return {
      model: cfg.defaultVideoModel ?? DEFAULT_CONFIG.defaultVideoModel,
      quality: cfg.defaultVideoQuality ?? DEFAULT_CONFIG.defaultVideoQuality,
      duration: cfg.defaultVideoDuration ?? DEFAULT_CONFIG.defaultVideoDuration
    };
  }
  if (type === 'music') {
    return {
      model: cfg.defaultMusicModel ?? DEFAULT_CONFIG.defaultMusicModel,
      quality: cfg.defaultMusicQuality ?? DEFAULT_CONFIG.defaultMusicQuality,
      duration: cfg.defaultMusicDuration ?? DEFAULT_CONFIG.defaultMusicDuration
    };
  }
  return {
    model: cfg.defaultImageModel ?? DEFAULT_CONFIG.defaultImageModel,
    quality: cfg.defaultImageQuality ?? DEFAULT_CONFIG.defaultImageQuality,
    duration: null
  };
}

export function getHomeDir() {
  return process.env.GFLOW_HOME
    ? path.resolve(process.env.GFLOW_HOME)
    : path.join(os.homedir(), '.gflow');
}

export function getPaths() {
  const home = getHomeDir();
  const cfg = readRawConfig(home);
  const outputRoot = cfg.outputDir
    ? path.resolve(cfg.outputDir)
    : path.join(home, 'outputs');

  return {
    home,
    configFile: path.join(home, 'config.json'),
    cdpSessionFile: path.join(home, 'cdp-session.json'),
    dbFile: path.join(home, 'catalog.sqlite'),
    profileDir: path.join(home, 'chrome-profile'),
    selectorsFile: path.join(home, 'selectors.json'),
    musicSelectorsFile: path.join(home, 'music-selectors.json'),
    modelsCacheFile: path.join(home, 'models-cache.json'),
    presetsFile: path.join(home, 'presets.json'),
    outputRoot,
    imagesDir: path.join(outputRoot, 'images'),
    videosDir: path.join(outputRoot, 'videos'),
    musicDir: path.join(outputRoot, 'music'),
    logsDir: path.join(home, 'logs')
  };
}

export function ensureDirs() {
  const p = getPaths();
  for (const dir of [p.home, p.profileDir, p.outputRoot, p.imagesDir, p.videosDir, p.musicDir, p.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return p;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function readRawConfig(home) {
  const file = path.join(home, 'config.json');
  if (!fs.existsSync(file)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Ayar dosyası okunamadı (${file}): ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Ayar dosyası geçersiz (${file}): kök değer bir JSON nesnesi olmalıdır.`);
  }
  return parsed;
}

export function loadConfig() {
  const p = ensureDirs();
  const saved = readRawConfig(p.home);
  const cfg = { ...DEFAULT_CONFIG, ...saved };
  cfg.cdpPort = validateCdpPort(cfg.cdpPort);
  return cfg;
}

export function saveConfig(patch) {
  const p = ensureDirs();
  const saved = readRawConfig(p.home);
  const next = { ...DEFAULT_CONFIG, ...saved, ...patch };
  next.cdpPort = validateCdpPort(next.cdpPort);
  writeJsonAtomic(p.configFile, next);
  return next;
}

function parseStringArrayConfig(key, rawValue) {
  if (Array.isArray(rawValue)) {
    const items = rawValue.map((v) => (typeof v === 'string' ? v.trim() : null));
    if (items.some((v) => !v)) {
      throw new Error(`"${key}" yalnızca boş olmayan metin öğelerinden oluşan bir dizi olmalıdır.`);
    }
    return items;
  }
  if (typeof rawValue !== 'string') {
    throw new Error(`"${key}" bir dizi veya virgülle ayrılmış URL listesi olmalıdır.`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  let parsedJson;
  let isJson = false;
  try {
    parsedJson = JSON.parse(trimmed);
    isJson = true;
  } catch {
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      throw new Error(`"${key}" için geçersiz JSON dizisi: "${rawValue}"`);
    }
  }
  if (isJson) {
    if (!Array.isArray(parsedJson)) {
      throw new Error(`"${key}" bir JSON dizisi olmalıdır.`);
    }
    const items = parsedJson.map((v) => (typeof v === 'string' ? v.trim() : null));
    if (items.some((v) => !v)) {
      throw new Error(`"${key}" yalnızca boş olmayan metin öğelerinden oluşan bir JSON dizisi olmalıdır.`);
    }
    return items;
  }
  return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

export function setConfigKey(key, rawValue) {
  if (!Object.hasOwn(DEFAULT_CONFIG, key)) {
    throw new Error(
      `Bilinmeyen ayar anahtarı: "${key}". Geçerli anahtarlar: ${Object.keys(DEFAULT_CONFIG).join(', ')}`
    );
  }
  let value = rawValue;
  const def = DEFAULT_CONFIG[key];
  if (key === 'cdpPort') {
    const parsed =
      typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())
        ? Number(rawValue.trim())
        : rawValue;
    value = validateCdpPort(parsed);
  } else if (typeof def === 'number') {
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (!trimmed) throw new Error(`"${key}" pozitif bir sayı olmalıdır.`);
      value = Number(trimmed);
    } else if (typeof rawValue === 'number') {
      value = rawValue;
    } else {
      throw new Error(`"${key}" pozitif bir sayı olmalıdır.`);
    }
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`"${key}" sıfırdan büyük geçerli bir sayı olmalıdır.`);
    }
  } else if (typeof def === 'boolean') {
    if (typeof rawValue === 'boolean') {
      value = rawValue;
    } else if (typeof rawValue === 'string') {
      const normalized = rawValue.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') {
        value = true;
      } else if (normalized === 'false' || normalized === '0') {
        value = false;
      } else {
        throw new Error(`"${key}" boolean olmalıdır (true, false, 1, 0).`);
      }
    } else {
      throw new Error(`"${key}" boolean olmalıdır (true, false, 1, 0).`);
    }
  } else if (Array.isArray(def)) {
    value = parseStringArrayConfig(key, rawValue);
  } else if (def === null) {
    if (rawValue === null || rawValue === 'null' || rawValue === '') {
      value = null;
    } else if (typeof rawValue === 'string') {
      value = rawValue;
    } else {
      throw new Error(`"${key}" metin veya null olmalıdır.`);
    }
  } else if (typeof def === 'string') {
    if (typeof rawValue !== 'string' || rawValue.trim() === '') {
      throw new Error(`"${key}" boş olmayan bir metin olmalıdır.`);
    }
    value = rawValue;
  }
  return saveConfig({ [key]: value });
}

/**
 * "30m", "24h", "7d", "2w" gibi süre ifadelerini milisaniyeye çevirir.
 */
export function parseDurationMs(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day|w|week)?$/);
  if (!m) {
    throw new Error(`Geçersiz süre formatı: "${input}". Örnek: 30m, 24h, 7d`);
  }
  const val = Number(m[1]);
  const unit = m[2] || 'h';
  const mult = {
    s: 1000,
    sec: 1000,
    m: 60_000,
    min: 60_000,
    h: 3_600_000,
    hr: 3_600_000,
    d: 86_400_000,
    day: 86_400_000,
    w: 604_800_000,
    week: 604_800_000
  }[unit];
  return Math.round(val * mult);
}
