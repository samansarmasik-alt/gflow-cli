import fs from 'node:fs';
import path from 'node:path';
import { connectToFlowPage, launchManagedChrome } from './browser.js';
import { ensureDirs, loadConfig } from './config.js';
import { clearInputField, createHumanizer } from './humanizer.js';
import { createMediaCaptureController } from './media-capture.js';
import { resolveModel, saveCachedModels, slugifyModelName } from './models.js';

// Geçerli minimal 1x1 PNG (mock/test modu için)
const MINIMAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// Minimal geçerli ftyp MP4 header (mock/test modu için)
const MINIMAL_MP4_BYTES = Buffer.from(
  '00000018667479706d703432000000006d70343269736f6d',
  'hex'
);

export function isMockMode(opts = {}) {
  return Boolean(opts.mock || process.env.GFLOW_MOCK === '1' || process.env.GFLOW_MOCK === 'true');
}

function loadCustomSelectors() {
  const { selectorsFile } = ensureDirs();
  if (!fs.existsSync(selectorsFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(selectorsFile, 'utf8'));
  } catch {
    return {};
  }
}

export async function loginFlow({ timeoutMs = 180_000 } = {}) {
  const cfg = loadConfig();
  if (isMockMode()) {
    return {
      authenticated: true,
      email: 'mock-user@example.com',
      credits: 1000,
      url: cfg.flowUrl,
      mock: true
    };
  }

  // Login her zaman görünür pencerede açılır (headless: false)
  await launchManagedChrome({ url: cfg.flowUrl, port: cfg.cdpPort, headless: false });
  const conn = await connectToFlowPage({ autoLaunch: false, targetUrl: cfg.flowUrl });

  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await dismissModals(conn.page);
      const status = await inspectSessionOnPage(conn.page);
      if (status.authenticated) {
        await scrapeLiveModelsOnPage(conn.page).catch(() => {});
        return status;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return await inspectSessionOnPage(conn.page);
  } finally {
    await conn.disconnect();
  }
}

export async function getSessionStatus({ mock = false, headless = null } = {}) {
  const cfg = loadConfig();
  if (isMockMode({ mock })) {
    return {
      authenticated: true,
      email: 'mock-user@example.com',
      credits: 1000,
      url: cfg.flowUrl,
      inWorkspace: true,
      mock: true
    };
  }

  const conn = await connectToFlowPage({ autoLaunch: false, targetUrl: cfg.flowUrl, headless });
  try {
    if (cfg.autoDismissModals) await dismissModals(conn.page);
    return await inspectSessionOnPage(conn.page);
  } finally {
    await conn.disconnect();
  }
}

/**
 * Google Flow'da zaman zaman açılan "Yenilikler / What's New / Güncelleme / Duyuru"
 * dialog ve overlay ekranlarını otomatik algılayıp kapatır.
 */
export async function dismissModals(page) {
  let dismissed = 0;
  for (let round = 0; round < 3; round++) {
    const clicked = await page
      .evaluate(() => {
        const dialogs = [
          ...document.querySelectorAll(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .mdc-dialog--open, .cdk-overlay-pane'
          )
        ].filter((d) => {
          const rect = d.getBoundingClientRect();
          if (rect.width <= 120 || rect.height <= 80) return false;
          if (d.classList.contains('cdk-overlay-pane')) {
            // Yalnızca tanıtım/walkthrough veya duyuru kartlarını hedefle (ayar/dropdown menülerine dokunma)
            const hasWalkthrough = Boolean(
              document.querySelector('.walkthrough-click-shield') ||
                /\b\d+\s*\/\s*\d+\b/.test(d.innerText || '')
            );
            return hasWalkthrough;
          }
          return true;
        });

        if (dialogs.length === 0) return false;

        const dismissPattern =
          /^(kapat|anladım|tamam|geç|atla|devam|devam et|şimdi değil|bitti|close|got it|dismiss|skip|continue|not now|done|ok|okay|no thanks|hayır,?\s*teşekkürler)$/i;

        for (const dlg of dialogs) {
          // Ayarlar / model seçici popover'ını yanlışlıkla kapatma
          const txt = (dlg.innerText || '').toLowerCase();
          if (txt.includes('nano banana') && txt.includes('16:9')) continue;

          const btns = [...dlg.querySelectorAll('button, [role="button"]')];
          // Önce "Atla / Skip / Kapat / Close" gibi kapatma butonlarını tercih et ("Sonraki" yerine)
          const prioritized = [
            ...btns.filter((b) =>
              /^(atla|skip|kapat|close|bitti|done|anladım|got it|dismiss|şimdi değil|not now)$/i.test(
                (b.innerText || b.getAttribute('aria-label') || '').trim()
              )
            ),
            ...btns
          ];
          for (const b of prioritized) {
            const label = (b.innerText || b.getAttribute('aria-label') || '').trim();
            if (dismissPattern.test(label) || /^close$/i.test(b.innerText?.trim() || '')) {
              b.click();
              return true;
            }
          }
        }
        return false;
      })
      .catch(() => false);

    if (!clicked) break;
    dismissed++;
    await new Promise((r) => setTimeout(r, 350));
  }
  return dismissed;
}

function createUiSettingError(message, details = {}) {
  const err = new Error(message);
  err.code = 'UI_SETTING_FAILED';
  err.details = details;
  return err;
}

async function pollUntil(check, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return true;
}

async function readToggleState(locator) {
  const ariaChecked = await locator.getAttribute('aria-checked').catch(() => null);
  if (ariaChecked === 'true' || ariaChecked === 'false') {
    return ariaChecked === 'true';
  }
  const ariaPressed = await locator.getAttribute('aria-pressed').catch(() => null);
  if (ariaPressed === 'true' || ariaPressed === 'false') {
    return ariaPressed === 'true';
  }
  const ariaSelected = await locator.getAttribute('aria-selected').catch(() => null);
  if (ariaSelected === 'true' || ariaSelected === 'false') {
    return ariaSelected === 'true';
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

/**
 * Flow Ajanı (Agent Mode) durumunu ayarlar.
 * Varsayılan: enabled = false (Ajan modu KAPALI, doğrudan üretim).
 * --agent-mode verilirse enabled = true (Ajan modu AÇIK).
 */
export async function setAgentMode(page, enabled = false, human = null, { type = 'image' } = {}) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());
  const expected = Boolean(enabled);

  // 1) Ajan modu kapalı isteniyorsa ve sağda ajan paneli açıksa kapat
  if (!expected) {
    const closeRight = page.locator('button:has-text("right_panel_close")').first();
    if (await closeRight.isVisible().catch(() => false)) {
      try {
        await click(closeRight);
      } catch (cause) {
        throw createUiSettingError(
          `Ajan sağ paneli kapatılamadı: ${cause.message}`,
          { setting: 'agentMode', expected, cause }
        );
      }
      if (human) await human.pause(240, 480);
      else await new Promise((r) => setTimeout(r, 450));
    }
  }

  // 2) Eski arayüz: Alt çubuktaki "Flow ajanı" / "Flow agent" toggle butonunu bul
  const agentBtn = page
    .locator(
      'button[aria-label*="Flow ajanı" i], button[aria-label*="Flow agent" i], button[aria-pressed]:has-text("spark")'
    )
    .first();

  if (await agentBtn.isVisible().catch(() => false)) {
    const rawBefore = await agentBtn.getAttribute('aria-pressed');
    const pressed = rawBefore === 'true';
    if (pressed !== expected) {
      try {
        await click(agentBtn);
      } catch (cause) {
        throw createUiSettingError(
          `Ajan modu toggle butonu tıklanamadı: ${cause.message}`,
          { setting: 'agentMode', expected, cause }
        );
      }
      if (human) await human.pause(260, 520);
      else await new Promise((r) => setTimeout(r, 500));
    }
    const rawAfter = await agentBtn.getAttribute('aria-pressed');
    return {
      found: true,
      agentMode: rawAfter === 'true' ? true : rawAfter === 'false' ? false : null
    };
  }

  // 3) Yeni slash-komut arayüzü: "Agent settings" / "Komutu kaldır" (/image, /video)
  const agentSettingsBtn = page
    .locator('button[aria-label*="Agent settings" i], button[aria-label*="Ajan ayarları" i]')
    .first();
  const removeCmdBtn = page
    .locator('button[aria-label*="Komutu kaldır" i], button[aria-label*="Remove command" i]')
    .first();
  const settingsTrigger = page
    .locator('button[aria-label*="Ayarlar tetikleyicisi" i], button[aria-label*="Settings trigger" i]')
    .first();

  const hasNewAgentUi =
    (await agentSettingsBtn.isVisible().catch(() => false)) ||
    (await removeCmdBtn.isVisible().catch(() => false));

  if (hasNewAgentUi) {
    if (expected) {
      if (await removeCmdBtn.isVisible().catch(() => false)) {
        await click(removeCmdBtn).catch(() => {});
        if (human) await human.pause(200, 380);
        else await new Promise((r) => setTimeout(r, 300));
      }
      const inAgent = await pollUntil(
        () => agentSettingsBtn.isVisible().catch(() => false),
        2000
      );
      return { found: true, agentMode: inAgent };
    }

    // Doğrudan üretim modu: aktif eski komut varsa kaldır, ardından /image veya /video uygula
    if (await removeCmdBtn.isVisible().catch(() => false)) {
      await click(removeCmdBtn).catch(() => {});
      if (human) await human.pause(180, 320);
      else await new Promise((r) => setTimeout(r, 250));
    }

    const slashCmd = type === 'video' ? '/video' : '/image';
    const textbox = page.locator('[role="textbox"], [contenteditable="true"]').first();
    if (await textbox.isVisible().catch(() => false)) {
      try {
        await click(textbox);
        await clearInputField(page, textbox);
        await page.keyboard.type(slashCmd, { delay: human?.enabled ? 35 : 0 });
        const option = page
          .locator('[role="option"], [role="menuitem"]')
          .filter({ hasText: new RegExp(escapeRegex(slashCmd), 'i') })
          .first();
        if (await pollUntil(() => option.isVisible().catch(() => false), 2000)) {
          await click(option);
        } else {
          await page.keyboard.press('Enter');
        }
      } catch (cause) {
        throw createUiSettingError(
          `Doğrudan üretim komutu (${slashCmd}) seçilemedi: ${cause.message}`,
          { setting: 'agentMode', expected, slashCmd, cause }
        );
      }
    }

    const directReady = await pollUntil(
      () => settingsTrigger.isVisible().catch(() => false),
      3500
    );
    return { found: true, agentMode: !directReady };
  }

  return { found: false, agentMode: false };
}

async function inspectSessionOnPage(page) {
  const url = page.url();
  const isGoogleAuthPage = /accounts\.google\.com/i.test(url);
  if (isGoogleAuthPage) {
    return { authenticated: false, email: null, credits: null, url, inWorkspace: false };
  }

  const info = await page.evaluate(() => {
    const bodyText = document.body?.innerText || '';

    const signInButtons = [...document.querySelectorAll('a, button')].filter((el) =>
      /^(sign in|giriş yap|oturum aç|get started|create with flow)$/i.test(
        (el.innerText || el.getAttribute('aria-label') || '').trim()
      )
    );

    let email = null;
    const accountEls = document.querySelectorAll('[aria-label*="@"], [title*="@"], img[alt*="@"]');
    for (const el of accountEls) {
      const raw =
        el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '';
      const m = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (m) {
        email = m[0];
        break;
      }
    }

    let credits = null;
    const creditMatch =
      bodyText.match(/([\d,]+)\s*(?:AI\s*)?credits?/i) ||
      bodyText.match(/(?:credits?|kredi)\s*[:\-]?\s*([\d,]+)/i);
    if (creditMatch) {
      const parsed = Number(creditMatch[1].replace(/,/g, ''));
      if (Number.isFinite(parsed)) credits = parsed;
    }

    const hasPromptBox = Boolean(
      document.querySelector('[role="textbox"], textarea, [contenteditable="true"]')
    );

    const hasNewProject = [...document.querySelectorAll('button, a')].some((el) =>
      /new project|yeni proje|create/i.test((el.innerText || '').trim())
    );

    return {
      email,
      credits,
      hasPromptBox,
      hasNewProject,
      hasSignInButton: signInButtons.length > 0 && !email && !hasPromptBox && !hasNewProject
    };
  });

  const authenticated =
    !isGoogleAuthPage &&
    !info.hasSignInButton &&
    (Boolean(info.email) || info.hasPromptBox || info.hasNewProject || info.credits !== null);

  return {
    authenticated,
    email: info.email,
    credits: info.credits,
    url,
    inWorkspace: info.hasPromptBox
  };
}

async function waitForSessionSettled(page, maxWaitMs = 12_000, autoDismiss = true) {
  const start = Date.now();
  let last = await inspectSessionOnPage(page);
  while (Date.now() - start < maxWaitMs) {
    if (autoDismiss) await dismissModals(page);
    last = await inspectSessionOnPage(page);
    if (last.authenticated) return last;
    if (/accounts\.google\.com/i.test(last.url)) return last;
    await new Promise((r) => setTimeout(r, 600));
  }
  return last;
}

export async function calibrateFlowUi({ headless = null } = {}) {
  const conn = await connectToFlowPage({ autoLaunch: true, headless });
  try {
    await pageWaitIdle(conn.page);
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
        buttons: pick('button, [role="button"]'),
        comboboxes: pick('select, [role="combobox"], [role="listbox"], [aria-haspopup]')
      };
    });

    const { selectorsFile } = ensureDirs();
    const calibration = {
      calibratedAt: new Date().toISOString(),
      ...snapshot
    };
    fs.writeFileSync(selectorsFile, JSON.stringify(calibration, null, 2) + '\n', 'utf8');
    return { selectorsFile, ...calibration };
  } finally {
    await conn.disconnect();
  }
}

export async function scrapeLiveModelsOnPage(page) {
  let trigger = page
    .locator(
      'button[aria-label*="Ayarlar tetikleyicisi" i], button[aria-label*="Settings trigger" i]'
    )
    .first();

  if (!(await trigger.isVisible().catch(() => false))) {
    // Yeni açılan projede sağ Ajan paneli açıksa kapatınca Ayarlar tetikleyicisi görünür olur
    await setAgentMode(page, false).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
  }

  if (!(await trigger.isVisible().catch(() => false))) {
    return { models: [], savedCount: 0, cacheFile: null };
  }

  await trigger.click().catch(() => {});
  await new Promise((r) => setTimeout(r, 500));

  const ignoreRx =
    /^(resim|image|video|kareler|içerik öğeleri|yükselt|close|x[1-4]|16:9|9:16|4:3|3:4|1:1|360p|720p|1080p|4k|arrow_drop_down|düşük|orta|yüksek|low|medium|high|standard)$/i;

  const discovered = [];
  const seenIds = new Set();

  for (const [kind, rx] of [
    ['image', /resim|image/i],
    ['video', /video/i]
  ]) {
    const radio = page.locator('button[role="radio"]').filter({ hasText: rx }).first();
    if (await radio.isVisible().catch(() => false)) {
      await radio.click().catch(() => {});
      await new Promise((r) => setTimeout(r, 350));
    }

    const dd = page
      .locator('button[aria-label*="Model ailesi" i], button[aria-label*="Select model" i]')
      .first();
    if (!(await dd.isVisible().catch(() => false))) continue;

    await dd.click().catch(() => {});
    await new Promise((r) => setTimeout(r, 450));

    const rawTexts = await page
      .locator(
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], .cdk-overlay-container button'
      )
      .evaluateAll((els) => els.map((e) => (e.innerText || '').trim()).filter(Boolean))
      .catch(() => []);

    for (const raw of rawTexts) {
      const cleaned = raw
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
        .replace(/\narrow_drop_down$/i, '')
        .replace(/\ninfo$/i, '')
        .trim();
      if (!cleaned || cleaned.includes('\n') || ignoreRx.test(cleaned)) continue;
      if (/^(16:9|9:16|4:3|3:4|1:1|360p|720p|1080p|x\d)/i.test(cleaned)) continue;

      const id = slugifyModelName(cleaned);
      if (!id || seenIds.has(`${kind}:${id}`)) continue;
      seenIds.add(`${kind}:${id}`);
      discovered.push({ id, displayName: cleaned, type: kind });
    }

    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
  }

  await page.keyboard.press('Escape').catch(() => {});
  await new Promise((r) => setTimeout(r, 200));

  let cacheFile = null;
  if (discovered.length > 0) {
    cacheFile = saveCachedModels(discovered);
  }
  return { models: discovered, savedCount: discovered.length, cacheFile };
}

export async function scrapeLiveModels({ headless = null } = {}) {
  const conn = await connectToFlowPage({ autoLaunch: true, headless });
  try {
    await ensureWorkspaceOpen(conn.page);
    const synced = await scrapeLiveModelsOnPage(conn.page);
    const session = await inspectSessionOnPage(conn.page);
    return {
      models: synced.models.map((m) => m.displayName),
      entries: synced.models,
      savedCount: synced.savedCount,
      cacheFile: synced.cacheFile,
      credits: session.credits,
      url: session.url
    };
  } finally {
    await conn.disconnect();
  }
}

export async function runGeneration(spec) {
  const {
    type,
    prompt,
    negativePrompt,
    modelId,
    aspectRatio,
    quality,
    count = 1,
    duration = 5,
    audio = true,
    agentMode = false,
    headless = null,
    humanize = true,
    humanSeed = null,
    refFiles = [],
    firstFrameFile = null,
    lastFrameFile = null,
    outputDir,
    assetIds = [],
    mock = false,
    onProgress = () => {}
  } = spec;

  fs.mkdirSync(outputDir, { recursive: true });

  const human = createHumanizer({ seed: humanSeed, enabled: Boolean(humanize) });

  if (isMockMode({ mock })) {
    const mockRes = runMockGeneration({
      type,
      modelId,
      aspectRatio,
      count,
      outputDir,
      assetIds,
      estimatedCredits: spec.estimatedCredits ?? 0
    });
    return { ...mockRes, humanize: human.enabled, humanSeed: human.seed };
  }

  const cfg = loadConfig();
  const model = resolveModel(modelId, type);
  const customSelectors = loadCustomSelectors();
  const connect = spec.connect || connectToFlowPage;
  const conn = await connect({ autoLaunch: true, targetUrl: cfg.flowUrl, headless });

  try {
    const session = await waitForSessionSettled(conn.page, 12_000, cfg.autoDismissModals);
    if (!session.authenticated) {
      const err = new Error(
        'Google hesabıyla oturum açılmamış. Önce `gflow auth login` çalıştırın.'
      );
      err.code = 'AUTH_REQUIRED';
      throw err;
    }

    onProgress(
      `Workspace hazırlanıyor...${human.enabled ? ` (humanizer seed: ${human.seed})` : ''}`
    );
    await ensureWorkspaceOpen(conn.page, human);
    if (cfg.autoDismissModals) await dismissModals(conn.page);

    if (cfg.autoSyncModels) {
      const { modelsCacheFile } = ensureDirs();
      const cacheStale =
        !fs.existsSync(modelsCacheFile) ||
        Date.now() - fs.statSync(modelsCacheFile).mtimeMs > 86_400_000;
      if (cacheStale) {
        await scrapeLiveModelsOnPage(conn.page).catch(() => {});
      }
    }

    await human.idleWander(conn.page);

    // Agent Mode varsayılan KAPALI; sadece --agent-mode ile açılır
    onProgress(`Ajan modu ${agentMode ? 'açılıyor' : 'kapatılıyor'}...`);
    const agentResult = await setAgentMode(conn.page, Boolean(agentMode), human, { type });
    if (!agentResult.found || agentResult.agentMode !== Boolean(agentMode)) {
      throw createUiSettingError(
        `Ajan modu doğrulanamadı (istenen: ${Boolean(agentMode)}, bulunan: ${agentResult.found}, durum: ${agentResult.agentMode}).`,
        { setting: 'agentMode', expected: Boolean(agentMode), ...agentResult }
      );
    }

    onProgress(`Ayarlar uygulanıyor (${type} / ${model?.displayName || modelId} / ${aspectRatio} / x${count})...`);
    await applySettingsOnPage(
      conn.page,
      {
        type,
        model,
        aspectRatio,
        quality,
        count,
        duration,
        audio
      },
      human
    );

    const uploads = [firstFrameFile, lastFrameFile, ...refFiles].filter(Boolean);
    if (uploads.length > 0) {
      onProgress(`${uploads.length} referans/kare dosyası yükleniyor...`);
      await uploadReferenceFiles(conn.page, uploads, human);
    }

    const fullPrompt = negativePrompt
      ? `${prompt}\n\nAvoid: ${negativePrompt}`
      : prompt;
    await fillPromptBox(conn.page, fullPrompt, customSelectors, human);

    const liveCost = await readLiveCreditCost(conn.page);
    if (liveCost !== null && liveCost > 0 && !spec.confirmCredits) {
      const err = new Error(
        `Google Flow bu işlem için canlı olarak ${liveCost} kredi istiyor. Onaylamak için --confirm-credits ile tekrar çalıştırın.`
      );
      err.code = 'CONFIRMATION_REQUIRED';
      err.liveCredits = liveCost;
      throw err;
    }

    // Üretim öncesi mevcut medya URL'lerini (tüm boyut varyantlarıyla) snapshot al
    await new Promise((r) => setTimeout(r, uploads.length > 0 ? 5500 : 800));
    const minGenElapsedMs = uploads.length > 0 ? 7500 : 3500;
    const timeoutMs = type === 'video' ? cfg.videoTimeoutMs : cfg.generationTimeoutMs;

    const downloaded = await captureFlowMediaOnPage({
      page: conn.page,
      type,
      modelId,
      aspectRatio,
      count,
      outputDir,
      assetIds,
      timeoutMs,
      domPollDelayMs: minGenElapsedMs,
      onProgress,
      clickGenerate: () => clickGenerateButton(conn.page, customSelectors, human)
    });

    // 2K/4K: Flow'da yükseltme üretim ayarı değil, indirme menüsündeki "Yükseltilmiş" varyantıdır.
    // Üretim biter, ardından görselin detay sayfası açılıp yükseltilmiş dosya indirilir.
    if (type === 'image' && (quality === '2k' || quality === '4k') && downloaded.length > 0) {
      const tier = quality === '4k' ? '4K' : '2K';
      onProgress(`${tier} yükseltilmiş görsel alınıyor...`);
      await upscaleDownloadedAssetsOnPage({
        page: conn.page,
        downloaded,
        tier,
        human
      });
    }

    if (downloaded.length === 0) {
      throw new Error(
        `Zaman aşımı (${Math.round(timeoutMs / 1000)}sn): Google Flow'dan çıktı yakalanamadı. ` +
          `UI değişmiş olabilir; \`gflow calibrate\` çalıştırın veya \`--headed\` ile izleyin.`
      );
    }

    const updatedSession = await inspectSessionOnPage(conn.page);
    const spent =
      liveCost !== null
        ? liveCost
        : session.credits !== null && updatedSession.credits !== null
          ? Math.max(0, session.credits - updatedSession.credits)
          : spec.estimatedCredits ?? 0;

    return {
      files: downloaded,
      creditsSpent: spent,
      remainingCredits: updatedSession.credits,
      accountEmail: updatedSession.email || session.email,
      humanize: human.enabled,
      humanSeed: human.seed
    };
  } finally {
    await conn.disconnect();
  }
}

export async function captureFlowMediaOnPage({
  page,
  type,
  modelId,
  aspectRatio,
  count = 1,
  outputDir,
  assetIds = [],
  timeoutMs = 120_000,
  domPollDelayMs = 3500,
  pollIntervalMs = 1500,
  maxAttempts = 3,
  maxKeyAttempts = null,
  retryCooldownMs = 3000,
  onProgress = () => {},
  clickGenerate,
  collectMedia = collectMediaUrls,
  fetchMedia = fetchMediaViaPage,
  writeFile = fs.writeFileSync,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
  const existingMedia = await collectMedia(page, type, { includeAll: true });
  const controller = createMediaCaptureController({
    page,
    baselineKeys: existingMedia,
    normalizeKey: normalizeMediaKey,
    matchResponse: (res) => {
      const ct = String(res.headers?.()?.['content-type'] || '').toLowerCase();
      const isTargetMedia =
        (type === 'image' && /^image\/(png|jpeg|jpg|webp)/.test(ct)) ||
        (type === 'video' && /^video\/(mp4|webm)/.test(ct));
      if (!isTargetMedia) return false;
      const url = typeof res.url === 'function' ? res.url() : '';
      return !isUiAssetUrl(url);
    },
    extractPayload: async (res, { url, key, contentType, headers }) => {
      const cl = Number(headers['content-length'] || 0);
      if (cl > 0 && cl < 40_000) return null;
      const body = await res.body();
      if (!body || body.length < 40_000) return null;
      return { url, key, contentType, buffer: body };
    },
    maxAttempts,
    maxKeyAttempts,
    retryCooldownMs,
    now
  });

  return await controller.withCapture(async () => {
    onProgress('Üretim başlatılıyor...');
    controller.markClick();
    await clickGenerate();

    const deadline = now() + timeoutMs;
    const downloaded = [];

    const saveMedia = ({ url, key, contentType, buffer }) => {
      const idx = downloaded.length;
      const ext = guessExtension(contentType, type);
      const assetId = assetIds[idx] || `${type === 'video' ? 'vid' : 'img'}_${now()}_${idx}`;
      const safeAspect = aspectRatio.replace(':', 'x');
      const fileName = `${assetId}_${safeAspect}_${modelId}.${ext}`;
      const filePath = path.join(outputDir, fileName);
      writeFile(filePath, buffer);
      controller.markCaptured(key || url);
      downloaded.push({
        assetId,
        filePath,
        mimeType: contentType,
        sourceUrl: url
      });
    };

    onProgress(`Çıktılar bekleniyor (hedef: ${count} adet)...`);
    while (now() < deadline && downloaded.length < count) {
      const ready = controller.drainReadyCandidates(now());
      for (const item of ready) {
        if (downloaded.length >= count) break;
        if (controller.isCaptured(item.key)) continue;
        saveMedia(item);
      }

      if (downloaded.length >= count) break;

      // İlk saniyeler dolduktan sonra DOM'a düşen yeni img/video elementlerini kontrol et
      if (now() - controller.getClickedAt() >= domPollDelayMs) {
        const currentMedia = await collectMedia(page, type, { includeAll: false, returnRaw: true });
        for (const url of currentMedia) {
          if (!controller.canAttempt(url, now())) continue;
          const data = await fetchMedia(page, url);
          if (data && data.buffer && data.buffer.length >= 35_000) {
            saveMedia({
              url,
              key: normalizeMediaKey(url),
              contentType: data.contentType,
              buffer: data.buffer
            });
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

export async function upscaleDownloadedAssetsOnPage({
  page,
  downloaded,
  tier,
  human = null,
  openAssetDetail = openAssetDetailByUrl,
  downloadUpscaled = downloadUpscaledAsset,
  unlinkFile = fs.unlinkSync,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
  for (const item of downloaded) {
    const originalPath = item.filePath;
    const wasOnEditRoute = /\/edit\//.test(String(page.url?.() || ''));
    let opened = false;
    try {
      opened = Boolean(await openAssetDetail(page, item.sourceUrl, human));
      if (!opened) continue;
      const result = await downloadUpscaled(page, {
        tier,
        targetPath: originalPath,
        human
      });
      if (result) {
        item.filePath = result.filePath;
        item.mimeType = /\.png$/i.test(result.filePath) ? 'image/png' : 'image/jpeg';
        item.upscaled = true;
        if (path.resolve(result.filePath) !== path.resolve(originalPath)) {
          try {
            unlinkFile(originalPath);
          } catch {
            // önizleme silinemezse sorun değil
          }
        }
      }
    } catch {
      // yükseltme başarısızsa önizleme dosyası korunur
    } finally {
      const navigatedToEdit =
        opened || (!wasOnEditRoute && /\/edit\//.test(String(page.url?.() || '')));
      if (navigatedToEdit) {
        await page.goBack({ timeout: 15_000 }).catch(() => {});
        await sleep(1200);
      }
    }
  }
  return downloaded;
}

function runMockGeneration({ type, modelId, aspectRatio, count, outputDir, assetIds, estimatedCredits }) {
  const files = [];
  const ext = type === 'video' ? 'mp4' : 'png';
  const mimeType = type === 'video' ? 'video/mp4' : 'image/png';
  const safeAspect = aspectRatio.replace(':', 'x');

  for (let i = 0; i < count; i++) {
    const assetId = assetIds[i] || `${type === 'video' ? 'vid' : 'img'}_mock_${i + 1}`;
    const fileName = `${assetId}_${safeAspect}_${modelId}.${ext}`;
    const filePath = path.join(outputDir, fileName);
    const payload =
      type === 'video'
        ? MINIMAL_MP4_BYTES
        : Buffer.from(MINIMAL_PNG_BASE64, 'base64');
    fs.writeFileSync(filePath, payload);
    files.push({
      assetId,
      filePath,
      mimeType,
      sourceUrl: `mock://flow.google/${assetId}.${ext}`
    });
  }

  return {
    files,
    creditsSpent: estimatedCredits,
    remainingCredits: Math.max(0, 1000 - estimatedCredits),
    accountEmail: 'mock-user@example.com',
    mock: true
  };
}

async function pageWaitIdle(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
}

async function ensureWorkspaceOpen(page, human = null) {
  await pageWaitIdle(page);
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());

  const inProject = /\/project\//i.test(page.url());
  const hasPrompt = await page
    .locator('[role="textbox"]')
    .first()
    .isVisible()
    .catch(() => false);

  if (inProject && hasPrompt) {
    // Yeni projeler /chat/new sohbet görünümünde açılabiliyor; "Tüm medya" çalışma alanına geç
    if (/\/project\/[^/]+\/chat\b/i.test(page.url())) {
      const allMediaLink = page
        .locator('a[href^="/project/"]')
        .filter({ hasText: /tüm medya|all media/i })
        .first();
      if (await allMediaLink.isVisible().catch(() => false)) {
        await click(allMediaLink).catch(() => {});
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return;
  }

  // Güncel ana sayfada "Yeni proje" butonu "Projeler / Projects" sekmesinin altında
  const projTab = page
    .locator('button[role="tab"], button')
    .filter({ hasText: /projeler|projects/i })
    .first();
  await projTab.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (await projTab.isVisible().catch(() => false)) {
    await click(projTab).catch(() => {});
    await new Promise((r) => setTimeout(r, 1000));
  }

  const newProj = page
    .getByRole('button', { name: /new project|yeni proje|create project/i })
    .first();
  await newProj.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  if (await newProj.isVisible().catch(() => false)) {
    await click(newProj).catch(() => {});
  } else {
    const existingProj = page.locator('a[href*="/project/"]').first();
    if (await existingProj.isVisible().catch(() => false)) {
      await click(existingProj).catch(() => {});
    }
  }

  await page.waitForURL(/\/project\//i, { timeout: 15_000 }).catch(() => {});
  await page
    .locator('[role="textbox"]')
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 })
    .catch(() => {});

  if (/\/project\/[^/]+\/chat\b/i.test(page.url())) {
    const allMediaLink = page
      .locator('a[href^="/project/"]')
      .filter({ hasText: /tüm medya|all media/i })
      .first();
    if (await allMediaLink.isVisible().catch(() => false)) {
      await click(allMediaLink).catch(() => {});
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export async function applySettingsOnPage(
  page,
  { type, model, aspectRatio, count, quality, duration, audio },
  human = null
) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());
  const wait = async (min, max) =>
    human ? human.pause(min, max) : new Promise((r) => setTimeout(r, Math.round((min + max) / 2)));

  const selectAndVerifyRadio = async (locator, settingName, expectedDesc) => {
    if (!(await locator.isVisible().catch(() => false))) {
      throw createUiSettingError(
        `Ayar kontrolü bulunamadı (${settingName}: ${expectedDesc}).`,
        { setting: settingName, expected: expectedDesc }
      );
    }
    // Menü açılırken aria-checked kısa süre eski değeri gösterebilir
    const isOn = async () => (await readToggleState(locator)) === true;
    if (!(await pollUntil(isOn, 600))) {
      try {
        await click(locator);
      } catch (cause) {
        throw createUiSettingError(
          `Ayar kontrolü tıklanamadı (${settingName}: ${expectedDesc}): ${cause.message}`,
          { setting: settingName, expected: expectedDesc, cause }
        );
      }
      await wait(150, 300);
    }
    if (!(await pollUntil(isOn, 2000))) {
      const verifiedState = await readToggleState(locator);
      throw createUiSettingError(
        `Ayar durumu doğrulanamadı (${settingName}: ${expectedDesc}, durum: ${verifiedState}).`,
        { setting: settingName, expected: expectedDesc, actual: verifiedState }
      );
    }
  };

  // "Ayarlar tetikleyicisi" / "Settings trigger" butonunu aç
  const trigger = page
    .locator(
      'button[aria-label*="Ayarlar tetikleyicisi" i], button[aria-label*="Settings trigger" i]'
    )
    .first();

  if (!(await trigger.isVisible().catch(() => false))) {
    throw createUiSettingError(
      'Google Flow ayarlar menüsü tetikleyicisi bulunamadı; üretim iptal edildi.',
      { setting: 'settingsTrigger' }
    );
  }

  try {
    await click(trigger);
  } catch (cause) {
    throw createUiSettingError(
      `Google Flow ayarlar menüsü açılamadı: ${cause.message}`,
      { setting: 'settingsTrigger', cause }
    );
  }
  await wait(280, 520);

  try {
    // 1) Tür seçimi: Resim / Image veya Video (slash-komut modunda /image veya /video zaten türü seçer)
    if (type) {
      const typeRx = type === 'image' ? /resim|image/i : /video/i;
      const typeRadio = page.locator('button[role="radio"]').filter({ hasText: typeRx }).first();
      const slashCmdActive = await page
        .locator('button[aria-label*="Komutu kaldır" i], button[aria-label*="Remove command" i]')
        .first()
        .isVisible()
        .catch(() => false);
      if (!slashCmdActive) {
        await pollUntil(() => typeRadio.isVisible().catch(() => false), 3000);
        await selectAndVerifyRadio(typeRadio, 'type', type);
      } else if (await typeRadio.isVisible().catch(() => false)) {
        await selectAndVerifyRadio(typeRadio, 'type', type);
      }
    }

    // 2) En-boy oranı (16:9, 4:3, 1:1, 3:4, 9:16)
    if (aspectRatio) {
      const ratioRx = new RegExp(`\\b${escapeRegex(aspectRatio)}\\b`);
      const ratioDropdown = page
        .locator('button[aria-label*="En-boy oranı" i], button[aria-label*="Aspect ratio" i]')
        .first();
      if (await ratioDropdown.isVisible().catch(() => false)) {
        // Yeni arayüz: oran radyo grubu yerine açılır menüde
        const isSelected = async () => ratioRx.test(await ratioDropdown.innerText().catch(() => ''));
        if (!(await isSelected())) {
          try {
            await click(ratioDropdown);
            await wait(220, 420);
            await click(
              page
                .locator('[role="menuitem"], [role="menuitemradio"], [role="option"]')
                .filter({ hasText: ratioRx })
                .first()
            );
          } catch (cause) {
            throw createUiSettingError(
              `En-boy oranı seçilemedi (${aspectRatio}): ${cause.message}`,
              { setting: 'aspectRatio', expected: aspectRatio, cause }
            );
          }
        }
        if (!(await pollUntil(isSelected, 2000))) {
          throw createUiSettingError(
            `En-boy oranı doğrulanamadı (${aspectRatio}).`,
            { setting: 'aspectRatio', expected: aspectRatio }
          );
        }
      } else {
        const ratioRadio = page.locator('button[role="radio"]').filter({ hasText: ratioRx }).first();
        await selectAndVerifyRadio(ratioRadio, 'aspectRatio', aspectRatio);
      }
    }

    // 3) Kalite (Düşük / Orta / Yüksek veya Low / Medium / High veya 360p/720p/1080p/4k)
    if (quality) {
      const qMap = {
        low: /düşük|low/i,
        standard: /orta|medium|standard/i,
        medium: /orta|medium/i,
        high: /yüksek|high/i,
        '1k': /düşük|orta|1k/i,
        '2k': /orta|yüksek|2k/i,
        '4k': /yüksek|4k/i
      };
      const qRx = qMap[quality] || new RegExp(escapeRegex(quality), 'i');
      const qRadio = page.locator('button[role="radio"]').filter({ hasText: qRx }).first();
      // Yeni arayüzde görsel için kalite seçeneği yok; varsayılan kalitede bu adım atlanır
      const qualityOptional = type === 'image' && quality === 'standard';
      if (!qualityOptional || (await qRadio.isVisible().catch(() => false))) {
        await selectAndVerifyRadio(qRadio, 'quality', quality);
      }
    }

    // 4) Adet (x1, x2, x3, x4)
    if (count && count >= 1 && count <= 4) {
      const countRadio = page
        .locator('button[role="radio"]')
        .filter({ hasText: new RegExp(`^x${count}$`, 'i') })
        .first();
      await selectAndVerifyRadio(countRadio, 'count', `x${count}`);
    }

    // 5) Video süresi ve ses ayarları (yalnızca video türünde)
    if (type === 'video' && duration !== undefined && duration !== null) {
      const durStr = escapeRegex(String(duration));
      const durRx = new RegExp(`(?:^|\\b)${durStr}\\s*(?:s|sn|sec|secs|seconds?|saniye)(?:\\b|$)`, 'i');
      const durRadio = page
        .locator('button[role="radio"], [role="radio"], button[aria-pressed]')
        .filter({ hasText: durRx })
        .first();
      await selectAndVerifyRadio(durRadio, 'duration', `${duration}s`);
    }

    if (type === 'video' && audio !== undefined && audio !== null) {
      const expectedAudio = Boolean(audio);
      const audioToggle = page
        .locator(
          'button[role="switch"][aria-label*="audio" i], button[role="switch"][aria-label*="ses" i], button[aria-label*="audio" i], button[aria-label*="ses" i], button[role="switch"]:has-text("Audio"), button[role="switch"]:has-text("Ses"), button[aria-pressed]:has-text("Audio"), button[aria-pressed]:has-text("Ses")'
        )
        .first();

      if (!(await audioToggle.isVisible().catch(() => false))) {
        throw createUiSettingError(
          `Video ses kontrolü bulunamadı (audio=${expectedAudio}).`,
          { setting: 'audio', expected: expectedAudio }
        );
      }

      const currentAudio = await readToggleState(audioToggle);
      if (currentAudio !== expectedAudio) {
        try {
          await click(audioToggle);
        } catch (cause) {
          throw createUiSettingError(
            `Video ses kontrolü tıklanamadı (audio=${expectedAudio}): ${cause.message}`,
            { setting: 'audio', expected: expectedAudio, cause }
          );
        }
        await wait(150, 300);
      }

      const verifiedAudio = await readToggleState(audioToggle);
      if (verifiedAudio !== expectedAudio) {
        throw createUiSettingError(
          `Video ses ayarı doğrulanamadı (beklenen: ${expectedAudio}, durum: ${verifiedAudio}).`,
          { setting: 'audio', expected: expectedAudio, actual: verifiedAudio }
        );
      }
    }

    // 6) Model seçimi (gerekirse Model ailesi dropdown'ını aç)
    if (model?.uiLabels?.length) {
      const modelDropdown = page
        .locator('button[aria-label*="Model ailesi" i], button[aria-label*="Select model" i]')
        .first();
      if (!(await modelDropdown.isVisible().catch(() => false))) {
        throw createUiSettingError(
          `Model seçici dropdown bulunamadı (beklenen: ${model.displayName || model.id}).`,
          { setting: 'model', expected: model.displayName || model.id }
        );
      }

      const matchesModel = (txt) =>
        model.uiLabels.some((lbl) => String(txt || '').toLowerCase().includes(lbl.toLowerCase()));

      const currentTxt = await modelDropdown.innerText().catch(() => '');
      if (!matchesModel(currentTxt)) {
        try {
          await click(modelDropdown);
        } catch (cause) {
          throw createUiSettingError(
            `Model seçici dropdown açılamadı: ${cause.message}`,
            { setting: 'model', expected: model.displayName || model.id, cause }
          );
        }
        await wait(220, 420);

        let clickedOption = false;
        for (const label of model.uiLabels) {
          const item = page
            .locator('[role="menuitem"], [role="option"], button')
            .filter({ hasText: new RegExp(escapeRegex(label), 'i') })
            .first();
          if (await item.isVisible().catch(() => false)) {
            try {
              await click(item);
            } catch (cause) {
              throw createUiSettingError(
                `Model seçeneği tıklanamadı ("${label}"): ${cause.message}`,
                { setting: 'model', expected: label, cause }
              );
            }
            await wait(180, 340);
            clickedOption = true;
            break;
          }
        }

        if (!clickedOption) {
          throw createUiSettingError(
            `Model seçeneği bulunamadı: ${model.displayName || model.uiLabels.join(', ')}.`,
            { setting: 'model', expected: model.uiLabels }
          );
        }

        const updatedTxt = await modelDropdown.innerText().catch(() => '');
        if (!matchesModel(updatedTxt)) {
          throw createUiSettingError(
            `Model seçimi doğrulanamadı (beklenen: ${model.displayName || model.uiLabels.join(' / ')}, görünen: "${updatedTxt.trim()}").`,
            { setting: 'model', expected: model.uiLabels, actual: updatedTxt.trim() }
          );
        }
      }
    }
  } finally {
    // Ayar popover'ını kapat
    await page.keyboard.press('Escape').catch(() => {});
    await wait(180, 340);
  }
}

async function uploadReferenceFiles(page, files, human = null) {
  if (!files || files.length === 0) return { uploaded: 0 };
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());

  const wait = async (ms) => new Promise((r) => setTimeout(r, ms));

  // 0) Açık kalmış overlay/backdrop varsa kapat ve prompt kutusunu odakla
  await closeOpenOverlays(page);
  const promptBox = page.locator('[role="textbox"]').first();
  if (await promptBox.isVisible().catch(() => false)) {
    await click(promptBox).catch(() => {});
    await wait(600);
  }

  const afterUpload = async () => {
    // Yüklemenin ("Yükleniyor" / "Uploading") bitmesini bekle (en az 1.5s, maks 35s)
    await wait(1500);
    const uploadDeadline = Date.now() + 35_000;
    while (Date.now() < uploadDeadline) {
      const stillUploading = await page
        .locator('.cdk-overlay-container')
        .innerText()
        .then((t) => /yükleniyor|uploading/i.test(t || ''))
        .catch(() => false);
      if (!stillUploading) break;
      await wait(500);
    }
    await wait(400);

    // Yüklenen her dosyayı "İsteme ekle" / "Add to prompt" ile prompta iliştir
    for (const f of files) {
      const baseName = path.basename(f);
      const overlayVisible = await page
        .locator('.cdk-overlay-container button')
        .first()
        .isVisible()
        .catch(() => false);
      if (!overlayVisible) {
        const reopenBtn = page
          .locator(
            'button[aria-label*="istem kutusuna ekle" i], button[aria-label*="Add content" i], button[aria-label*="İçerik ekle" i]'
          )
          .last();
        if (await reopenBtn.isVisible().catch(() => false)) {
          await click(reopenBtn).catch(() => {});
          await wait(600);
        }
      }

      const addToPromptBtns = page
        .locator('.cdk-overlay-container button, [role="dialog"] button')
        .filter({ hasText: /isteme ekle|add to prompt/i });

      if ((await addToPromptBtns.count()) > 0) {
        const targetBtn = addToPromptBtns.first();
        if (await targetBtn.isVisible().catch(() => false)) {
          await click(targetBtn).catch(() => {});
          await wait(750);
          continue;
        }
      }

      const cardBtn = page
        .locator('.cdk-overlay-container button, [role="dialog"] button')
        .filter({ hasText: new RegExp(escapeRegex(baseName), 'i') })
        .first();
      if (await cardBtn.isVisible().catch(() => false)) {
        await click(cardBtn).catch(() => {});
        await wait(750);
      }
    }

    await closeOpenOverlays(page);
  };

  // 1) Composer'daki "+" ("İçerik öğelerini istem kutusuna ekle" / "Add content")
  const addBtn = page
    .locator(
      'button[aria-label*="istem kutusuna ekle" i], button[aria-label*="Add content" i], button[aria-label*="İçerik ekle" i]'
    )
    .last();

  if (await addBtn.isVisible().catch(() => false)) {
    const fcPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
    await click(addBtn).catch(() => {});
    await wait(700);

    const uploadItem = page
      .locator('flow-menu-item, [role="menuitem"], [role="option"], button')
      .filter({ hasText: /yükle|upload|bilgisayardan|bu cihazdan|from device|dosya seç|görsel yükle/i })
      .first();

    if (await uploadItem.isVisible().catch(() => false)) {
      const fcMenuPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
      await click(uploadItem).catch(() => {});
      const fc = await fcMenuPromise;
      if (fc) {
        await fc.setFiles(files);
        await afterUpload();
        return { uploaded: files.length, method: 'filechooser-menu' };
      }
    }

    const directFc = await fcPromise;
    if (directFc) {
      await directFc.setFiles(files);
      await afterUpload();
      return { uploaded: files.length, method: 'filechooser-direct' };
    }
  }

  // 2) Menü açıldıktan sonra DOM'a düşen gizli file input
  const lateInput = page.locator('input[type="file"]').first();
  for (let i = 0; i < 6 && (await lateInput.count()) === 0; i++) {
    await wait(400);
  }
  if ((await lateInput.count()) > 0) {
    await lateInput.setInputFiles(files);
    await afterUpload();
    return { uploaded: files.length, method: 'late-input' };
  }

  // 3) Son çare: composer'a sürükle-bırak
  try {
    await dropFilesOnComposer(page, files);
    await afterUpload();
    return { uploaded: files.length, method: 'drop' };
  } catch {
    // aşağıdaki hataya düşer
  }

  throw new Error(
    'Referans görsel yükleme alanı bulunamadı. `gflow calibrate` çalıştırıp UI yapısını kontrol edin.'
  );
}

async function dropFilesOnComposer(page, files) {
  const target = page.locator('[role="textbox"]').first();
  const payload = files.map((filePath) => {
    const ext = path.extname(filePath).toLowerCase().replace('.', '');
    const mime =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
    return { name: path.basename(filePath), type: mime, b64: fs.readFileSync(filePath).toString('base64') };
  });

  const dataTransfer = await page.evaluateHandle((items) => {
    const dt = new DataTransfer();
    for (const item of items) {
      const bin = atob(item.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], item.name, { type: item.type }));
    }
    return dt;
  }, payload);

  await target.dispatchEvent('dragover', { dataTransfer });
  await target.dispatchEvent('drop', { dataTransfer });
}

function extensionFromFileName(name, fallback = 'jpg') {
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : fallback;
}

// Üretilen görselin detay sayfasını (…/edit/<asset>) açar; medya URL'si eşleşmezse false döner.
async function openAssetDetailByUrl(page, mediaUrl, human = null) {
  const key = normalizeMediaKey(mediaUrl);
  const point = await page.evaluate((target) => {
    const strip = (u) => String(u || '').replace(/=[a-zA-Z0-9_-]+$/, '');
    const el = [...document.querySelectorAll('img')].find((i) => strip(i.currentSrc || i.src) === target);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, key);
  if (!point) return false;
  await page.mouse.move(point.x, point.y).catch(() => {});
  await new Promise((r) => setTimeout(r, 450));
  await page.mouse.click(point.x, point.y).catch(() => {});
  const navigated = await page
    .waitForURL(/\/edit\//, { timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  return navigated || /\/edit\//.test(page.url());
}

// Flow'un indirme menüsünden "2K/4K Yükseltilmiş" varyantını indirir.
async function downloadUpscaledAsset(page, { tier, targetPath, human = null }) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());

  const downloadBtn = page
    .locator(
      'button[aria-label*="Medyayı indir" i], button[aria-label*="Download media" i], button[aria-label*="Download" i]'
    )
    .first();
  if (!(await downloadBtn.isVisible().catch(() => false))) return null;
  await click(downloadBtn).catch(() => {});
  await new Promise((r) => setTimeout(r, 1400));

  const menuItem = page
    .locator('flow-menu-item')
    .filter({ hasText: new RegExp(`^\\s*${tier}\\b`, 'i') })
    .first();
  const fallbackItem = page
    .locator('[role="menuitem"], [role="option"], button')
    .filter({ hasText: new RegExp(`\\b${tier}\\b`, 'i') })
    .first();
  const target = (await menuItem.isVisible().catch(() => false)) ? menuItem : fallbackItem;
  if (!(await target.isVisible().catch(() => false))) {
    await page.keyboard.press('Escape').catch(() => {});
    return null;
  }

  const downloadPromise = page.waitForEvent('download', { timeout: 180_000 }).catch(() => null);
  await click(target).catch(() => {});
  const download = await downloadPromise;
  if (!download) return null;

  const ext = extensionFromFileName(download.suggestedFilename(), 'jpg');
  const filePath = targetPath.replace(/\.[a-z0-9]+$/i, `.${ext}`);
  await download.saveAs(filePath);
  return { filePath, suggestedFilename: download.suggestedFilename() || '' };
}

async function closeOpenOverlays(page) {
  for (let i = 0; i < 3; i++) {
    const backdrop = page.locator('.cdk-overlay-backdrop-showing').first();
    if (!(await backdrop.isVisible().catch(() => false))) break;
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    if (await backdrop.isVisible().catch(() => false)) {
      await backdrop.click({ position: { x: 10, y: 10 }, force: true }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

export async function fillPromptBox(page, text, customSelectors = {}, human = null, opts = {}) {
  const candidates = [
    customSelectors.promptSelector,
    'div[role="textbox"][aria-label*="oluşturmak" i]',
    'div[role="textbox"][aria-label*="create" i]',
    'div[role="textbox"][aria-label*="Sırada" i]',
    'div[role="textbox"]',
    '[role="textbox"][contenteditable="true"]',
    'textarea[placeholder*="prompt" i]',
    'textarea[placeholder*="describe" i]'
  ].filter(Boolean);

  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      if (human) {
        await human.typeText(page, loc, text, opts.platform ? { platform: opts.platform } : undefined);
      } else {
        await loc.click();
        await clearInputField(page, loc, { platform: opts.platform ?? process.platform });
        await page.keyboard.insertText(text);
        await new Promise((r) => setTimeout(r, 250));
      }
      return;
    }
  }
  throw new Error('Prompt giriş kutusu bulunamadı. `gflow calibrate` ile UI yapısını inceleyin.');
}

async function readLiveCreditCost(page) {
  return await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    for (const btn of buttons) {
      const txt = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
      if (/oluşturmaya başla|generate|create|arrow_forward/i.test(txt)) {
        const m = txt.match(/(\d+)\s*(?:credits?|kredi)/i);
        if (m) return Number(m[1]);
      }
    }
    return null;
  });
}

async function clickGenerateButton(page, customSelectors = {}, human = null) {
  const click = async (loc) => (human ? human.clickLocator(page, loc) : loc.click());

  if (customSelectors.generateSelector) {
    const custom = page.locator(customSelectors.generateSelector).first();
    if (await custom.isVisible().catch(() => false)) {
      await click(custom);
      return;
    }
  }

  const primary = page
    .locator(
      'button[aria-label*="Oluşturmaya başla" i], button[aria-label*="Generate" i], button:has-text("arrow_forward")'
    )
    .last();

  if (await primary.isVisible().catch(() => false)) {
    await click(primary);
    return;
  }

  await page.keyboard.press('Enter');
}

function normalizeMediaKey(url) {
  if (!url) return '';
  // Google Flow /asb/...=s400-rw vs =s1600-rw aynı görselin farklı boyut varyantlarıdır
  return String(url).replace(/=[a-zA-Z0-9_-]+$/, '');
}

async function collectMediaUrls(page, type, { includeAll = false, returnRaw = false } = {}) {
  const urls = await page.evaluate(
    ({ mediaType, all }) => {
      const isIgnored = (u) =>
        !u ||
        /gstatic\.com|lh3\.google\.com|lh3\.googleusercontent\.com\/a\/|perlin\.png|favicon/i.test(u);
      const out = new Set();
      if (mediaType === 'image') {
        for (const img of document.querySelectorAll('img')) {
          const src = img.currentSrc || img.src;
          if ((all || img.naturalWidth >= 400) && !isIgnored(src)) {
            out.add(src);
          }
        }
      } else {
        for (const vid of document.querySelectorAll('video, video source')) {
          const src = vid.currentSrc || vid.src;
          if (src && !isIgnored(src)) out.add(src);
        }
      }
      return [...out];
    },
    { mediaType: type, all: includeAll }
  );
  if (returnRaw) return new Set(urls);
  return new Set(urls.map(normalizeMediaKey));
}

function isUiAssetUrl(url) {
  return (
    !url ||
    /gstatic\.com|lh3\.google\.com|lh3\.googleusercontent\.com\/a\/|perlin\.png|favicon|\/icons\/|\/assets\//i.test(
      url
    )
  );
}

async function fetchMediaViaPage(page, url) {
  try {
    const res = await page.evaluate(async (targetUrl) => {
      const r = await fetch(targetUrl);
      if (!r.ok) return null;
      const ct = r.headers.get('content-type') || '';
      const buf = await r.arrayBuffer();
      const bytes = Array.from(new Uint8Array(buf));
      return { contentType: ct, bytes };
    }, url);
    if (!res) return null;
    return { contentType: res.contentType, buffer: Buffer.from(res.bytes) };
  } catch {
    return null;
  }
}

function guessExtension(contentType, type) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('webm')) return 'webm';
  if (ct.includes('mp4')) return 'mp4';
  return type === 'video' ? 'mp4' : 'png';
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
