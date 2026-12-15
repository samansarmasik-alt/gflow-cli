import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { ensureDirs, getPaths, loadConfig, validateCdpPort } from './config.js';

/**
 * Bilgisayardaki gerçek Chrome / Edge yürütülebilir dosyasını bulur.
 * Varsayılan olarak headless (--headless=new) başlatılır;
 * auth login veya --headed/--visible verildiğinde görünür pencere açılır.
 */
export function findBrowserExecutable(preferredPath = null) {
  if (preferredPath && fs.existsSync(preferredPath)) {
    return preferredPath;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge'
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

export async function isCdpAlive(port = 9222) {
  const validPort = validateCdpPort(port);
  try {
    const res = await fetch(`http://127.0.0.1:${validPort}/json/version`, {
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function launchManagedChrome({
  url = null,
  port = null,
  headless = null,
  startupTimeoutMs = 15_000
} = {}) {
  const cfg = loadConfig();
  const paths = ensureDirs();
  const cdpPort = validateCdpPort(port !== null && port !== undefined ? port : cfg.cdpPort);
  const runHeadless = headless !== null ? Boolean(headless) : Boolean(cfg.headless);

  const existing = await isCdpAlive(cdpPort);
  if (existing) {
    const existingIsHeadless = isCdpProcessHeadless(cdpPort, existing);
    // Eğer kullanıcı --headed (görünür) istedi ama mevcut Chrome headless ise yeniden başlat
    if (!runHeadless && existingIsHeadless) {
      await closeExistingCdpBrowser(cdpPort);
    } else {
      return {
        alreadyRunning: true,
        port: cdpPort,
        version: existing,
        headless: existingIsHeadless
      };
    }
  }

  const exe = findBrowserExecutable(cfg.chromePath);
  if (!exe) {
    throw new Error(
      'Google Chrome veya Edge bulunamadı. `gflow config set chromePath "C:\\...\\chrome.exe"` ile yol tanımlayın.'
    );
  }

  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${paths.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1440,960'
  ];

  if (runHeadless) {
    args.push('--headless=new', '--mute-audio');
  } else {
    args.push('--new-window', '--window-position=80,50');
  }

  if (url) args.push(url);

  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: runHeadless
  });

  let spawnError = null;
  child.once('error', (err) => {
    spawnError = err;
  });

  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      await terminateProcess(child.pid);
      throw new Error(`Chrome başlatılamadı: ${spawnError.message}`, { cause: spawnError });
    }
    const info = await isCdpAlive(cdpPort);
    if (info) {
      writeCdpSession(paths.cdpSessionFile, {
        pid: child.pid,
        port: cdpPort,
        headless: runHeadless,
        executablePath: exe,
        startedAt: new Date().toISOString()
      });
      child.unref();
      return {
        alreadyRunning: false,
        port: cdpPort,
        version: info,
        pid: child.pid,
        exe,
        headless: runHeadless
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(350, remaining)));
  }

  await terminateProcess(child.pid);
  if (spawnError) {
    throw new Error(`Chrome başlatılamadı: ${spawnError.message}`, { cause: spawnError });
  }
  throw new Error(
    `Chrome başlatıldı ancak CDP portu (${cdpPort}) 15 saniye içinde yanıt vermedi.`
  );
}

export async function connectToStudioPage({
  studio = 'flow',
  autoLaunch = true,
  targetUrl = null,
  headless = null
} = {}) {
  const cfg = loadConfig();
  const cdpPort = validateCdpPort(cfg.cdpPort);
  const defaultUrl = studio === 'music' ? cfg.musicUrl : cfg.flowUrl;
  const studioUrl = targetUrl || defaultUrl;
  const matchRe =
    studio === 'music'
      ? /flowmusic\.(app|google)|labs\.google\/fx\/tools\/music/i
      : /labs\.google\/fx\/tools\/flow|flow\.google/i;
  const wantVisible = headless === false || (headless === null && cfg.headless === false);

  let alive = await isCdpAlive(cdpPort);
  const aliveIsHeadless = Boolean(alive && isCdpProcessHeadless(cdpPort, alive));
  let shouldCloseBrowserOnDisconnect = false;
  let launchedBrowser = false;

  if (!alive) {
    if (!autoLaunch) {
      throw new Error(
        `Chrome CDP (${cdpPort}) çalışmıyor. Önce \`gflow auth login\` komutunu çalıştırın.`
      );
    }
    const launched = await launchManagedChrome({ url: studioUrl, port: cdpPort, headless });
    launchedBrowser = !launched.alreadyRunning;
    if (launched.headless && !cfg.keepBrowserAlive) {
      shouldCloseBrowserOnDisconnect = true;
    }
  } else if (wantVisible && aliveIsHeadless) {
    // Mevcut Chrome headless çalışıyorsa kapatıp görünür pencerede yeniden başlat
    const launched = await launchManagedChrome({ url: studioUrl, port: cdpPort, headless: false });
    launchedBrowser = !launched.alreadyRunning;
  } else if (aliveIsHeadless && !wantVisible && !cfg.keepBrowserAlive) {
    shouldCloseBrowserOnDisconnect = true;
  }

  let browser = null;
  let context;
  let page;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    context = browser.contexts()[0] || (await browser.newContext());

    page = context.pages().find((p) => matchRe.test(p.url()));

    if (!page) {
      // Eğer başka bir stüdyo sekmesi zaten açıksa onu ezme; yeni sekme aç
      const hasOtherStudioTab = context
        .pages()
        .some((p) => /flow\.google|flowmusic\.(app|google)|labs\.google/i.test(p.url()));
      page = hasOtherStudioTab ? await context.newPage() : context.pages()[0] || (await context.newPage());
      await page.goto(studioUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
  } catch (err) {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (launchedBrowser || shouldCloseBrowserOnDisconnect) {
      await closeExistingCdpBrowser(cdpPort).catch(() => {});
    }
    throw err;
  }

  if (wantVisible) {
    await bringPageToFront(context, page).catch(() => {});
  }

  return {
    browser,
    context,
    page,
    async disconnect() {
      try {
        await browser.close();
      } catch {
        // ignore
      }
      if (shouldCloseBrowserOnDisconnect) {
        await closeExistingCdpBrowser(cdpPort);
      }
    }
  };
}

export async function connectToFlowPage(opts = {}) {
  return connectToStudioPage({ studio: 'flow', ...opts });
}

async function bringPageToFront(context, page) {
  await page.bringToFront().catch(() => {});
  try {
    const cdp = await context.newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    if (windowId) {
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal' }
      }).catch(() => {});
    }
    await cdp.detach().catch(() => {});
  } catch {
    // ignore
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function terminateProcess(pid, graceMs = 1500) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
      if (!isProcessAlive(pid)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

function readCdpSession(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

function writeCdpSession(sessionFile, session) {
  const tmp = `${sessionFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, sessionFile);
}

function removeCdpSession(sessionFile) {
  try {
    fs.rmSync(sessionFile, { force: true });
  } catch {
    // ignore
  }
}

function isCdpProcessHeadless(port, versionInfo) {
  const { cdpSessionFile } = getPaths();
  const session = readCdpSession(cdpSessionFile);
  if (
    session &&
    session.port === port &&
    typeof session.headless === 'boolean' &&
    isProcessAlive(session.pid)
  ) {
    return session.headless;
  }
  return /HeadlessChrome/i.test(versionInfo?.['User-Agent'] || '');
}

async function closeExistingCdpBrowser(port) {
  const validPort = validateCdpPort(port);
  const { cdpSessionFile } = getPaths();

  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${validPort}`);
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.close').catch(() => {});
    await browser.close().catch(() => {});
  } catch {
    // ignore
  }

  let closedGracefully = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!(await isCdpAlive(validPort))) {
      closedGracefully = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const session = readCdpSession(cdpSessionFile);
  if (closedGracefully) {
    if (session && session.port === validPort) {
      removeCdpSession(cdpSessionFile);
    }
    return;
  }

  if (session && session.port === validPort && Number.isInteger(session.pid)) {
    await terminateProcess(session.pid, 1500);
    removeCdpSession(cdpSessionFile);
  }
}
