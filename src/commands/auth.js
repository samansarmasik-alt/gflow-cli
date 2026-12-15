import fs from 'node:fs';
import { connectToStudioPage } from '../browser.js';
import { getPaths, loadConfig } from '../config.js';
import { getSessionStatus, loginFlow } from '../flow-driver.js';
import { getMusicSessionStatus, loginMusicFlow } from '../music-driver.js';
import { c, EXIT_CODES, printError, printJson } from '../output.js';

export function registerAuthCommands(
  program,
  {
    getSessionStatus: getFlowSessionStatus = getSessionStatus,
    getMusicSessionStatus: getMusicStatus = getMusicSessionStatus
  } = {}
) {
  const auth = program
    .command('auth')
    .description('Google hesabı oturum yönetimi (Chrome CDP üzerinden güvenli giriş)');

  auth
    .command('login')
    .description('İzole Chrome profili açar ve Google AI Flow + Music Flow girişini tek seferde yapar')
    .option('--studio <target>', 'Hazırlanacak stüdyo (all | flow | music)', 'all')
    .option('--timeout <seconds>', 'Giriş bekleme süresi (saniye)', '180')
    .option('--json', 'JSON çıktı ver')
    .action(async (opts) => {
      try {
        if (!opts.json) {
          process.stdout.write(
            `${c('cyan', '→')} Google Flow & Music Flow için izole Chrome penceresi açılıyor...\n` +
              `  Açılan pencerede Gmail hesabınızla giriş yapın. Giriş tamamlanınca her iki stüdyo da otomatik hazırlanacak.\n`
          );
        }
        const timeoutMs = Number(opts.timeout) * 1000;
        let status;
        let musicStatus = null;
        if (opts.studio === 'music') {
          musicStatus = await loginMusicFlow({ timeoutMs });
          status = musicStatus;
        } else {
          status = await loginFlow({ timeoutMs });
          if (status.authenticated && opts.studio !== 'flow') {
            musicStatus = await getMusicSessionStatus().catch(() => null);
            if (!musicStatus?.authenticated) {
              musicStatus = await loginMusicFlow({ timeoutMs }).catch(() => null);
            }
          }
        }
        if (opts.json) {
          printJson({ ok: status.authenticated, ...status, ...(musicStatus ? { music: musicStatus } : {}) });
          if (!status.authenticated) process.exitCode = EXIT_CODES.AUTH_REQUIRED;
          return;
        }
        if (status.authenticated) {
          process.stdout.write(
            `${c('green', '✓')} Giriş başarılı! Hesap: ${c('bold', status.email || '(algılandı)')}` +
              (status.credits !== null ? ` | Kredi: ${c('yellow', status.credits)}` : '') +
              (musicStatus?.authenticated ? ` | Music Studio: ${c('green', 'hazır')}` : '') +
              '\n'
          );
        } else {
          printError('Giriş zaman aşımına uğradı veya tamamlanmadı.', {
            exitCode: EXIT_CODES.AUTH_REQUIRED,
            details: { hint: 'Açılan Chrome penceresinde Google hesabınıza giriş yapıp tekrar deneyin.' }
          });
        }
      } catch (err) {
        printError(err.message, { json: opts.json, exitCode: EXIT_CODES.BROWSER_ERROR });
      }
    });

  auth
    .command('status')
    .description('Aktif Google oturumu ve kredi bakiyesini kontrol eder')
    .option('--studio <target>', 'Kontrol edilecek stüdyo (flow | music | all)', 'flow')
    .option('--mock', 'Mock/test modunda çalıştır')
    .option('--json', 'JSON çıktı ver')
    .action(async (opts) => {
      try {
        const studio = String(opts.studio || 'flow').toLowerCase();
        if (studio === 'music') {
          const ms = await getMusicStatus({ mock: opts.mock });
          if (opts.json) {
            printJson({ ok: ms.authenticated, ...ms });
            if (!ms.authenticated) process.exitCode = EXIT_CODES.AUTH_REQUIRED;
            return;
          }
          process.stdout.write(
            ms.authenticated
              ? `${c('green', '✓ Music Studio oturumu aktif')} (${ms.email || 'aktif'})\n`
              : `${c('red', '✗ Music Studio oturumu aktif değil')}\n`
          );
          if (!ms.authenticated) process.exitCode = EXIT_CODES.AUTH_REQUIRED;
          return;
        }

        const status = await getFlowSessionStatus({ mock: opts.mock });
        const musicStatus =
          studio === 'all' ? await getMusicStatus({ mock: opts.mock }).catch(() => null) : null;
        const ok =
          studio === 'all'
            ? Boolean(status.authenticated) && Boolean(musicStatus?.authenticated)
            : Boolean(status.authenticated);

        if (opts.json) {
          printJson({ ok, ...status, ...(musicStatus ? { music: musicStatus } : {}) });
          if (!ok) process.exitCode = EXIT_CODES.AUTH_REQUIRED;
          return;
        }
        if (status.authenticated) {
          process.stdout.write(`${c('green', '✓ Oturum aktif')}\n`);
          process.stdout.write(`  Hesap  : ${status.email || '(bilinmiyor)'}\n`);
          process.stdout.write(
            `  Kredi  : ${status.credits !== null ? c('yellow', status.credits) : '(okunamadı)'}\n`
          );
          process.stdout.write(`  URL    : ${status.url}\n`);
          if (studio === 'all') {
            process.stdout.write(
              `  Music  : ${musicStatus?.authenticated ? c('green', 'aktif') : c('red', 'kapalı')}\n`
            );
          }
        } else {
          process.stdout.write(`${c('red', '✗ Oturum aktif değil')}\n`);
          process.stdout.write(`  Giriş yapmak için: ${c('cyan', 'gflow auth login')}\n`);
        }
        if (!ok) process.exitCode = EXIT_CODES.AUTH_REQUIRED;
      } catch (err) {
        printError(err.message, {
          json: opts.json,
          exitCode: EXIT_CODES.AUTH_REQUIRED,
          details: { hint: 'Önce `gflow auth login` ile Chrome oturumunu başlatın.' }
        });
      }
    });

  auth
    .command('logout')
    .description('İzole Chrome profilini ve kayıtlı oturum çerezlerini temizler')
    .option('--json', 'JSON çıktı ver')
    .action(async (opts) => {
      try {
        const { profileDir } = getPaths();
        if (fs.existsSync(profileDir)) {
          fs.rmSync(profileDir, { recursive: true, force: true });
        }
        const cfg = loadConfig();
        if (opts.json) {
          printJson({ ok: true, clearedProfile: profileDir, cdpPort: cfg.cdpPort });
        } else {
          process.stdout.write(
            `${c('green', '✓')} Oturum profili temizlendi: ${profileDir}\n` +
              `  Not: Eğer gflow Chrome penceresi hâlâ açıksa kapatın.\n`
          );
        }
      } catch (err) {
        printError(err.message, {
          json: opts.json,
          details: { hint: 'Açık gflow Chrome penceresini kapatıp tekrar deneyin.' }
        });
      }
    });
}
