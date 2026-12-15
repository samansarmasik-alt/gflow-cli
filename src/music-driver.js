import fs from 'node:fs';
import path from 'node:path';
import { connectToStudioPage, launchManagedChrome } from './browser.js';
import { ensureDirs, loadConfig } from './config.js';
import { dismissModals, isMockMode } from './flow-driver.js';
import { clearInputField, createHumanizer } from './humanizer.js';
import { createMediaCaptureController } from './media-capture.js';
import { resolveModel } from './models.js';

// Geçerli minimal 44-byte RIFF/WAVE PCM header (mock/test modu için)
const MINIMAL_WAV_BYTES = Buffer.from(
  '524946462400000057415645666d7420100000000100010044ac000088580100020010006461746100000000',
  'hex'
);

function loadMusicSelectors() {
  const { musicSelectorsFile } = ensureDirs();
  if (!fs.existsSync(musicSelectorsFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(musicSelectorsFile, 'utf8'));
  } catch {
    return {};
  }
}

export async function loginMusicFlow({ timeoutMs = 180_000 } = {}) {
  const cfg = loadConfig();
  if (isMockMode()) {
    return {
      authenticated: true,
      email: 'mock-user@example.com',
      credits: 1000,
      url: cfg.musicUrl,
      studio: 'music',
      mock: true
    };
  }

  await launchManagedChrome({ url: cfg.musicUrl, port: cfg.cdpPort, headless: false });
  const conn = await connectToStudioPage({
    studio: 'music',
    autoLaunch: false,
    targetUrl: cfg.musicUrl,
    headless: false
  });

  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await dismissModals(conn.page);
      const status = await inspectMusicSession(conn.page);
      if (status.authenticated) return status;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return await inspectMusicSession(conn.page);
  } finally {
    await conn.disconnect();
  }
}

export async function getMusicSessionStatus({ mock = false, headless = null } = {}) {
  const cfg = loadConfig();
  if (isMockMode({ mock })) {
    return {
      authenticated: true,
      email: 'mock-user@example.com',
      credits: 1000,
      url: cfg.musicUrl,
      inWorkspace: true,
      studio: 'music',
      mock: true
    };
  }

  const conn = await connectToStudioPage({
    studio: 'music',
    autoLaunch: false,
    targetUrl: cfg.musicUrl,
    headless
  });
  try {
    if (cfg.autoDismissModals) await dismissModals(conn.page);
    return await inspectMusicSession(conn.page);
  } finally {
    await conn.disconnect();
  }
}

export async function calibrateMusicUi({ headless = null } = {}) {
  const conn = await connectToStudioPage({ studio: 'music', autoLaunch: true, headless });
  try {
    await conn.page.waitForLoadState('domcontentloaded').catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    await dismissModals(conn.page);

    const snapshot = await conn.page.evaluate(() => {
      const pick = (selector) =>
        [...document.querySelectorAll(selector)]
          .slice(0, 60)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role'),
            ariaLabel: el.getAttribute('aria-label'),
            placeholder: el.getAttribute('placeholder'),
            text: (el.innerText || '').trim().slice(0, 80),
            id: el.id || null,
            dataTestId: el.getAttribute('data-testid') || null
          }))
          .filter((x) => x.text || x.ariaLabel || x.placeholder || x.dataTestId);

      return {
        url: location.href,
        title: document.title,
        textboxes: pick('textarea, input[type="text"], [role="textbox"], [contenteditable="true"]'),
        buttons: pick('button, [role="button"], [role="switch"]'),
        comboboxes: pick('select, [role="combobox"], [role="listbox"], [aria-haspopup]')
      };
    });

    const { musicSelectorsFile } = ensureDirs();
    const calibration = {
      calibratedAt: new Date().toISOString(),
      studio: 'music',
      ...snapshot
    };
    fs.writeFileSync(musicSelectorsFile, JSON.stringify(calibration, null, 2) + '\n', 'utf8');
    return { selectorsFile: musicSelectorsFile, ...calibration };
  } finally {
    await conn.disconnect();
  }
}

export async function runMusicGeneration(spec) {
  const {
    prompt,
    lyrics = null,
    instrumental = false,
    modelId,
    count = 1,
    duration = 60,
    headless = null,
    humanize = true,
    humanSeed = null,
    outputDir,
    assetIds = [],
    mock = false,
    onProgress = () => {}
  } = spec;

  fs.mkdirSync(outputDir, { recursive: true });
  const human = createHumanizer({ seed: humanSeed, enabled: Boolean(humanize) });

  if (isMockMode({ mock })) {
    const files = [];
    for (let i = 0; i < count; i++) {
      const assetId = assetIds[i] || `mus_mock_${i + 1}`;
      const fileName = `${assetId}_${modelId}.wav`;
      const filePath = path.join(outputDir, fileName);
      fs.writeFileSync(filePath, MINIMAL_WAV_BYTES);
      files.push({
        assetId,
        filePath,
        mimeType: 'audio/wav',
        sourceUrl: `mock://flowmusic.google/${assetId}.wav`
      });
    }
    return {
      files,
      creditsSpent: spec.estimatedCredits ?? 0,
      remainingCredits: Math.max(0, 1000 - (spec.estimatedCredits ?? 0)),
      accountEmail: 'mock-user@example.com',
      mock: true,
      humanize: human.enabled,
      humanSeed: human.seed
    };
  }

  const cfg = loadConfig();
  const model = resolveModel(modelId, 'music');
  const customSelectors = loadMusicSelectors();
  const connect = spec.connect || connectToStudioPage;
  const conn = await connect({
    studio: 'music',
    autoLaunch: true,
    targetUrl: cfg.musicUrl,
    headless
  });

  try {
    const session = await waitForMusicSession(conn.page, 12_000, cfg.autoDismissModals);
    if (!session.authenticated) {
      const err = new Error(
        'Flow Music Studio (flowmusic.app) oturumu açık değil. `gflow auth login --studio music` çalıştırıp "Google ile devam et" ile giriş yapın.'
      );
      err.code = 'AUTH_REQUIRED';
      throw err;
    }

    onProgress(
      `Music Flow Studio hazırlanıyor...${human.enabled ? ` (humanizer seed: ${human.seed})` : ''}`
    );
    if (cfg.autoDismissModals) await dismissModals(conn.page);
    await human.idleWander(conn.page);

    const inCompose = !spec.agentMode ? await openComposePanel(conn.page, human) : false;

    if (inCompose) {
      await toggleInstrumental(conn.page, Boolean(instrumental), human);
      if (!instrumental) {
        await fillLyricsBox(conn.page, lyrics || '', customSelectors, human, { clearIfEmpty: true });
      }
    }

    if (model?.uiLabels?.length) {
      await selectMusicModel(conn.page, model, human);
    }

    if (spec.refFiles?.length > 0) {
      await uploadMusicReference(conn.page, spec.refFiles);
    }

    if (inCompose) {
      await fillMusicPromptBox(conn.page, prompt, customSelectors, human, { useCompose: true });
    } else {
      const chatParts = [prompt];
      if (instrumental) chatParts.push('Instrumental only, no vocals.');
      if (lyrics && String(lyrics).trim()) chatParts.push(`Lyrics:\n${String(lyrics).trim()}`);
      await fillMusicPromptBox(conn.page, chatParts.join('\n\n'), customSelectors, human, {
        useCompose: false
      });
    }

    const liveCost = await readLiveMusicCredits(conn.page);
    if (liveCost !== null && liveCost > 0 && !spec.confirmCredits) {
      const err = new Error(
        `Google Flow Music bu işlem için canlı olarak ${liveCost} kredi istiyor. Onaylamak için --confirm-credits ile tekrar çalıştırın.`
      );
      err.code = 'CONFIRMATION_REQUIRED';
      err.liveCredits = liveCost;
      throw err;
    }

    const timeoutMs = cfg.musicTimeoutMs || 240_000;
    const downloaded = await captureMusicMediaOnPage({
      context: conn.context,
      page: conn.page,
      modelId,
      count,
      outputDir,
      assetIds,
      timeoutMs,
      onProgress,
      progressMessage: `Müzik üretimi başlatılıyor (${model?.displayName || modelId}, ~${duration}sn)...`,
      clickGenerate: () => clickMusicGenerate(conn.page, customSelectors, human, { useCompose: inCompose })
    });

    if (downloaded.length === 0) {
      throw new Error(
        `Zaman aşımı (${Math.round(timeoutMs / 1000)}sn): Flow Music Studio'dan ses çıktısı yakalanamadı. ` +
          `\`gflow calibrate --studio music\` çalıştırın veya \`--headed\` ile kontrol edin.`
      );
    }

    const updated = await inspectMusicSession(conn.page);
    const spent =
      liveCost !== null
        ? liveCost
        : session.credits !== null && updated.credits !== null
          ? Math.max(0, session.credits - updated.credits)
          : spec.estimatedCredits ?? 0;

    return {
      files: downloaded,
      creditsSpent: spent,
      remainingCredits: updated.credits,
      accountEmail: updated.email || session.email,
      humanize: human.enabled,
      humanSeed: human.seed
    };
  } finally {
    await conn.disconnect();
  }
}

export async function captureMusicMediaOnPage({
  context,
  page,
  modelId,
  count = 1,
  outputDir,
  assetIds = [],
  timeoutMs = 240_000,
  domPollDelayMs = 3000,
  pollIntervalMs = 1500,
  maxAttempts = 3,
  retryCooldownMs = 3000,
  onProgress = () => {},
  progressMessage = null,
  clickGenerate,
  collectAudio = collectAudioUrls,
  downloadAudio = downloadFullAudio,
  writeFile = fs.writeFileSync,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
  const existingAudio = await collectAudio(page);
  const controller = createMediaCaptureController({
    page,
    baselineKeys: existingAudio,
    normalizeKey: (url) => String(url || ''),
    matchResponse: (res) => {
      const url = typeof res.url === 'function' ? res.url() : '';
      const ct = String(res.headers?.()?.['content-type'] || '').toLowerCase();
      return (
        isMusicClipUrl(url) ||
        /^audio\/(mpeg|mp3|wav|x-wav|mp4|aac|ogg|webm|flac)/i.test(ct)
      );
    },
    maxAttempts,
    maxKeyAttempts: maxAttempts,
    retryCooldownMs,
    now
  });

  return await controller.withCapture(async () => {
    if (progressMessage) onProgress(progressMessage);
    controller.markClick();
    await clickGenerate();

    const deadline = now() + timeoutMs;
    const downloaded = [];

    const saveAudio = (url, data) => {
      const idx = downloaded.length;
      const ext = guessAudioExt(data.contentType, url);
      const assetId = assetIds[idx] || `mus_${now()}_${idx}`;
      const filePath = path.join(outputDir, `${assetId}_${modelId}.${ext}`);
      writeFile(filePath, data.buffer);
      controller.markCaptured(url);
      downloaded.push({
        assetId,
        filePath,
        mimeType: data.contentType || 'audio/mp4',
        sourceUrl: url
      });
    };

    while (now() < deadline && downloaded.length < count) {
      const ready = controller.drainReadyCandidates(now());
      for (const item of ready) {
        if (downloaded.length >= count) break;
        if (!controller.canAttempt(item.url, now())) continue;
        const data = await downloadAudio(context, page, item.url);
        if (data && data.buffer && data.buffer.length >= 20_000) {
          saveAudio(item.url, data);
        } else {
          const failure = controller.recordFailure(item.url, {
            currentTime: now(),
            reason: data ? 'undersized' : 'fetch_failed'
          });
          if (!failure.exhausted) {
            controller.requeueCandidate(item);
          }
        }
      }

      if (downloaded.length >= count) break;

      if (now() - controller.getClickedAt() >= domPollDelayMs) {
        const domUrls = await collectAudio(page);
        for (const url of domUrls) {
          if (!controller.canAttempt(url, now())) continue;
          const data = await downloadAudio(context, page, url);
          if (data && data.buffer && data.buffer.length >= 20_000) {
            saveAudio(url, data);
            if (downloaded.length >= count) break;
          } else {
            controller.recordFailure(url, {
              currentTime: now(),
              reason: data ? 'undersized' : 'fetch_failed'
            });
          }
        }
      }

      if (downloaded.length >= count) break;
      await sleep(pollIntervalMs);
    }

    return downloaded;
  });
}

async function inspectMusicSession(page) {
  const url = page.url();
  if (/accounts\.google\.com/i.test(url)) {
    return { authenticated: false, email: null, credits: null, url, inWorkspace: false, studio: 'music' };
  }

  const info = await page.evaluate(() => {
    const bodyText = document.body?.innerText || '';
    const signInButtons = [...document.querySelectorAll('a, button')].filter((el) =>
      /^(sign in|sign up|log in|giriş yap|kaydol|oturum aç|google ile devam et|continue with google)$/i.test(
        (el.innerText || el.getAttribute('aria-label') || '').trim()
      )
    );

    let email = null;
    for (const el of document.querySelectorAll('[aria-label*="@"], [title*="@"], img[alt*="@"]')) {
      const raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '';
      const m = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (m) {
        email = m[0];
        break;
      }
    }

    let credits = null;
    const cm =
      bodyText.match(/([\d,]+)\s*(?:AI\s*)?credits?/i) ||
      bodyText.match(/(?:credits?|kredi)\s*[:\-]?\s*([\d,]+)/i);
    if (cm) {
      const parsed = Number(cm[1].replace(/,/g, ''));
      if (Number.isFinite(parsed)) credits = parsed;
    }

    const hasPromptBox = Boolean(
      document.querySelector('[role="textbox"], textarea, [contenteditable="true"]')
    );

    // flowmusic.app landing sayfasında giriş yapılmadan da Chat message textarea'sı var;
    // Giriş yap / Kaydol / Google ile devam et butonları görünüyorsa oturum kapalıdır.
    return {
      email,
      credits,
      hasPromptBox,
      hasSignInButton: signInButtons.length > 0 && !email
    };
  });

  return {
    authenticated: !info.hasSignInButton && (Boolean(info.email) || info.hasPromptBox || info.credits !== null),
    email: info.email,
    credits: info.credits,
    url,
    inWorkspace: info.hasPromptBox,
    studio: 'music'
  };
}

async function waitForMusicSession(page, maxWaitMs = 12_000, autoDismiss = true) {
  const start = Date.now();
  let last = await inspectMusicSession(page);
  while (Date.now() - start < maxWaitMs) {
    if (autoDismiss) await dismissModals(page);
    last = await inspectMusicSession(page);
    if (last.authenticated || /accounts\.google\.com/i.test(last.url)) return last;
    await new Promise((r) => setTimeout(r, 600));
  }
  return last;
}

async function openComposePanel(page, human) {
  const soundBox = page.locator('textarea[aria-label="Sound description"]').first();
  if (await soundBox.isVisible().catch(() => false)) {
    return true;
  }

  const composeBtn = page
    .locator('button[aria-label*="Toggle compose panel" i], button:has-text("Compose")')
    .first();
  if (!(await composeBtn.isVisible().catch(() => false))) {
    return false;
  }

  await human.clickLocator(page, composeBtn).catch(() => {});
  await soundBox.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
  return await soundBox.isVisible().catch(() => false);
}

function createUiSettingError(message, details = {}) {
  const err = new Error(message);
  err.code = 'UI_SETTING_FAILED';
  err.details = details;
  return err;
}

async function readMusicToggleState(locator) {
  const ariaPressed = await locator.getAttribute('aria-pressed').catch(() => null);
  if (ariaPressed === 'true' || ariaPressed === 'false') {
    return ariaPressed === 'true';
  }
  const ariaChecked = await locator.getAttribute('aria-checked').catch(() => null);
  if (ariaChecked === 'true' || ariaChecked === 'false') {
    return ariaChecked === 'true';
  }
  const dataState = await locator.getAttribute('data-state').catch(() => null);
  if (dataState === 'checked' || dataState === 'on' || dataState === 'active') return true;
  if (dataState === 'unchecked' || dataState === 'off' || dataState === 'inactive') return false;
  if (typeof locator.isChecked === 'function') {
    const checked = await locator.isChecked().catch(() => null);
    if (typeof checked === 'boolean') return checked;
  }
  return null;
}

export async function toggleInstrumental(page, enabled, human = null) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());
  const pause = async (min, max) =>
    human ? human.pause(min, max) : new Promise((r) => setTimeout(r, Math.round((min + max) / 2)));
  const expected = Boolean(enabled);

  const toggle = page
    .locator(
      'button[aria-label="Toggle instrumental mode"], button[role="switch"][aria-label*="instrumental" i], button[role="switch"][aria-label*="enstrümantal" i], button:has-text("Instrumental"), button:has-text("Enstrümantal")'
    )
    .first();

  if (!(await toggle.isVisible().catch(() => false))) {
    throw createUiSettingError(
      `Enstrümantal mod kontrolü bulunamadı (istenen: ${expected}).`,
      { setting: 'instrumental', expected }
    );
  }

  const current = await readMusicToggleState(toggle);
  if (current !== expected) {
    try {
      await click(toggle);
    } catch (cause) {
      throw createUiSettingError(
        `Enstrümantal mod kontrolü tıklanamadı: ${cause.message}`,
        { setting: 'instrumental', expected, cause }
      );
    }
    await pause(180, 350);
  }

  const verified = await readMusicToggleState(toggle);
  if (verified !== expected) {
    throw createUiSettingError(
      `Enstrümantal mod durumu doğrulanamadı (beklenen: ${expected}, durum: ${verified}).`,
      { setting: 'instrumental', expected, actual: verified }
    );
  }
}

export async function selectMusicModel(page, model, human = null) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());
  const pause = async (min, max) =>
    human ? human.pause(min, max) : new Promise((r) => setTimeout(r, Math.round((min + max) / 2)));

  const dropdown = page
    .locator('button[aria-label*="Model" i], button:has-text("Lyria")')
    .first();
  if (!(await dropdown.isVisible().catch(() => false))) {
    throw createUiSettingError(
      `Müzik model seçici dropdown bulunamadı (beklenen: ${model?.displayName || model?.id}).`,
      { setting: 'model', expected: model?.displayName || model?.id }
    );
  }

  const matchesModel = (txt) =>
    model.uiLabels.some((l) => String(txt || '').toLowerCase().includes(l.toLowerCase()));

  const cur = await dropdown.innerText().catch(() => '');
  if (matchesModel(cur)) return;

  try {
    await click(dropdown);
  } catch (cause) {
    throw createUiSettingError(
      `Müzik model seçici dropdown açılamadı: ${cause.message}`,
      { setting: 'model', expected: model?.displayName || model?.id, cause }
    );
  }
  await pause(220, 420);

  let clickedOption = false;
  for (const label of model.uiLabels) {
    const opt = page
      .locator('[role="menuitem"], [role="option"], button')
      .filter({ hasText: new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') })
      .first();
    if (await opt.isVisible().catch(() => false)) {
      try {
        await click(opt);
      } catch (cause) {
        throw createUiSettingError(
          `Müzik model seçeneği tıklanamadı ("${label}"): ${cause.message}`,
          { setting: 'model', expected: label, cause }
        );
      }
      await pause(180, 320);
      clickedOption = true;
      break;
    }
  }

  if (!clickedOption) {
    throw createUiSettingError(
      `Müzik model seçeneği bulunamadı: ${model?.displayName || model.uiLabels.join(', ')}.`,
      { setting: 'model', expected: model.uiLabels }
    );
  }

  const updated = await dropdown.innerText().catch(() => '');
  if (!matchesModel(updated)) {
    throw createUiSettingError(
      `Müzik model seçimi doğrulanamadı (beklenen: ${model?.displayName || model.uiLabels.join(' / ')}, görünen: "${updated.trim()}").`,
      { setting: 'model', expected: model.uiLabels, actual: updated.trim() }
    );
  }
}

export async function fillLyricsBox(
  page,
  lyrics,
  customSelectors = {},
  human = null,
  { clearIfEmpty = false, platform } = {}
) {
  const candidates = [
    customSelectors.lyricsSelector,
    'textarea[aria-label="Lyrics"]',
    'textarea[placeholder*="lyric" i]',
    'textarea[placeholder*="söz" i]',
    '[role="textbox"][aria-label*="lyric" i]'
  ].filter(Boolean);
  const effectivePlatform = platform ?? human?.platform ?? process.platform;

  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      const text = String(lyrics || '').trim();
      if (text) {
        if (human) {
          await human.typeText(page, loc, text, platform ? { platform } : undefined);
        } else {
          await loc.click();
          await clearInputField(page, loc, { platform: effectivePlatform });
          await page.keyboard.insertText(text);
        }
      } else if (clearIfEmpty) {
        const cur = await loc.inputValue().catch(() => '');
        if (cur && cur.trim()) {
          if (human) {
            await human.clickLocator(page, loc);
          } else {
            await loc.click();
          }
          await clearInputField(page, loc, { platform: effectivePlatform });
          if (human) {
            await human.pause(120, 240);
          }
        }
      }
      return;
    }
  }
}

async function uploadMusicReference(page, files) {
  if (!files || files.length === 0) return;
  const audioInput = page.locator('input[aria-label="Upload audio file"]').first();
  const imageInput = page.locator('input[aria-label="Upload image file"]').first();
  const audioFiles = files.filter((f) => /\.(mp3|wav|m4a|ogg|flac|aac|webm)$/i.test(f));
  const imageFiles = files.filter((f) => !/\.(mp3|wav|m4a|ogg|flac|aac|webm)$/i.test(f));
  if (audioFiles.length > 0 && (await audioInput.count()) > 0) {
    await audioInput.setInputFiles(audioFiles);
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (imageFiles.length > 0 && (await imageInput.count()) > 0) {
    await imageInput.setInputFiles(imageFiles);
    await new Promise((r) => setTimeout(r, 1200));
  }
}

async function fillMusicPromptBox(page, text, customSelectors, human, { useCompose = false } = {}) {
  const candidates = useCompose
    ? [
        customSelectors.soundSelector,
        'textarea[aria-label="Sound description"]',
        customSelectors.promptSelector,
        'textarea[aria-label="Chat message"]',
        'textarea[placeholder*="Ask Producer" i]'
      ].filter(Boolean)
    : [
        customSelectors.promptSelector,
        'textarea[aria-label="Chat message"]',
        'textarea[placeholder*="Ask Producer" i]',
        'textarea[placeholder*="Şarkını anlat" i]',
        'textarea[placeholder*="describe" i]',
        'textarea[placeholder*="music" i]',
        'textarea[placeholder*="song" i]',
        'textarea[placeholder*="müzik" i]',
        'div[role="textbox"]',
        'textarea'
      ].filter(Boolean);

  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      await human.typeText(page, loc, text);
      return;
    }
  }
  throw new Error('Müzik prompt kutusu bulunamadı. `gflow calibrate --studio music` çalıştırın.');
}

async function readLiveMusicCredits(page) {
  return await page.evaluate(() => {
    for (const btn of document.querySelectorAll('button')) {
      const txt = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
      if (/generate|create|oluştur/i.test(txt)) {
        const m = txt.match(/(\d+)\s*(?:credits?|kredi)/i);
        if (m) return Number(m[1]);
      }
    }
    return null;
  });
}

async function clickMusicGenerate(page, customSelectors, human, { useCompose = false } = {}) {
  if (customSelectors.generateSelector) {
    const custom = page.locator(customSelectors.generateSelector).first();
    if (await custom.isVisible().catch(() => false)) {
      await human.clickLocator(page, custom);
      return;
    }
  }
  const btn = useCompose
    ? page
        .locator('button:has-text("Generate"), button:has-text("Oluştur"), button[aria-label="Send message"]')
        .last()
    : page
        .locator(
          'button[aria-label="Send message"], button[aria-label*="Send" i], button[aria-label*="Gönder" i], button[aria-label*="Generate" i], button[aria-label*="Oluştur" i], button:has-text("Generate"), button:has-text("Create")'
        )
        .first();
  if (await btn.isVisible().catch(() => false)) {
    await human.clickLocator(page, btn);
    return;
  }
  await page.keyboard.press('Enter');
}

function isMusicClipUrl(url) {
  return Boolean(
    url && /media\.flowmusic\.app\/clips\/|\.(m4a|mp3|wav|flac|ogg|aac)(\?|$)/i.test(url)
  );
}

async function collectAudioUrls(page) {
  const urls = await page.evaluate(() => {
    const out = new Set();
    for (const el of document.querySelectorAll('audio, audio source')) {
      const src = el.currentSrc || el.src;
      if (src) out.add(src);
    }
    for (const entry of performance.getEntriesByType('resource')) {
      if (
        entry.name &&
        /media\.flowmusic\.app\/clips\/|\.(m4a|mp3|wav|flac|ogg|aac)(\?|$)/i.test(entry.name)
      ) {
        out.add(entry.name);
      }
    }
    return [...out];
  });
  return new Set(urls);
}

async function downloadFullAudio(context, page, url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (res.ok) {
      const ct = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length >= 20_000) return { contentType: ct, buffer: buf };
    }
  } catch {
    // fallback to context.request
  }

  try {
    const res = await context.request.get(url, { timeout: 30_000 });
    if (res.ok()) {
      const ct = res.headers()['content-type'] || '';
      const buf = await res.body();
      if (buf.length >= 20_000) return { contentType: ct, buffer: buf };
    }
  } catch {
    // fallback to page fetch
  }

  return await fetchAudioViaPage(page, url);
}

async function fetchAudioViaPage(page, url) {
  try {
    const res = await page.evaluate(async (targetUrl) => {
      const r = await fetch(targetUrl);
      if (!r.ok) return null;
      const ct = r.headers.get('content-type') || '';
      const buf = await r.arrayBuffer();
      return { contentType: ct, bytes: Array.from(new Uint8Array(buf)) };
    }, url);
    if (!res) return null;
    return { contentType: res.contentType, buffer: Buffer.from(res.bytes) };
  } catch {
    return null;
  }
}

function guessAudioExt(contentType, url = '') {
  const u = String(url).toLowerCase();
  if (/\.m4a(\?|$)/.test(u)) return 'm4a';
  if (/\.mp3(\?|$)/.test(u)) return 'mp3';
  if (/\.wav(\?|$)/.test(u)) return 'wav';
  if (/\.flac(\?|$)/.test(u)) return 'flac';
  if (/\.ogg(\?|$)/.test(u)) return 'ogg';
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('wav')) return 'wav';
  if (ct.includes('ogg')) return 'ogg';
  if (ct.includes('flac')) return 'flac';
  if (ct.includes('aac') || ct.includes('mp4')) return 'm4a';
  if (ct.includes('webm')) return 'webm';
  return 'mp3';
}
