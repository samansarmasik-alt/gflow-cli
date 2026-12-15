import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_CONFIG,
  ensureDirs,
  getHomeDir,
  getPaths,
  loadConfig,
  parseDurationMs,
  saveConfig,
  setConfigKey
} from '../../src/config.js';

describe('src/config.js unit tests', () => {
  let tmpHome;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.GFLOW_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-unit-config-'));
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

  it('resolves home directory from GFLOW_HOME and defaults to ~/.gflow when unset', () => {
    assert.equal(getHomeDir(), path.resolve(tmpHome));
    delete process.env.GFLOW_HOME;
    assert.equal(getHomeDir(), path.join(os.homedir(), '.gflow'));
    process.env.GFLOW_HOME = tmpHome;
  });

  it('computes paths, respects custom outputDir, and creates directories with ensureDirs', () => {
    const defaultPaths = ensureDirs();
    assert.equal(defaultPaths.home, path.resolve(tmpHome));
    assert.equal(defaultPaths.outputRoot, path.join(path.resolve(tmpHome), 'outputs'));
    assert.ok(fs.existsSync(defaultPaths.imagesDir));
    assert.ok(fs.existsSync(defaultPaths.videosDir));
    assert.ok(fs.existsSync(defaultPaths.musicDir));
    assert.ok(fs.existsSync(defaultPaths.logsDir));

    const customOut = path.join(tmpHome, 'custom-out');
    saveConfig({ outputDir: customOut });
    const customPaths = getPaths();
    assert.equal(customPaths.outputRoot, path.resolve(customOut));
    assert.equal(customPaths.imagesDir, path.join(path.resolve(customOut), 'images'));
  });

  it('loads defaults, saves patches atomically, and rejects corrupt config.json without overwriting it', () => {
    const initial = loadConfig();
    assert.deepEqual(initial, DEFAULT_CONFIG);

    const updated = saveConfig({ defaultImageAspect: '4:3', cdpPort: 9333 });
    assert.equal(updated.defaultImageAspect, '4:3');
    assert.equal(updated.cdpPort, 9333);
    assert.equal(loadConfig().cdpPort, 9333);

    // Corrupt JSON throws instead of silently resetting user config
    const configFile = getPaths().configFile;
    fs.writeFileSync(configFile, '{corrupt json', 'utf8');
    assert.throws(() => loadConfig(), /Ayar dosyası okunamadı/);
    assert.equal(fs.readFileSync(configFile, 'utf8'), '{corrupt json');
  });

  it('validates and coerces types in setConfigKey', () => {
    const numCfg = setConfigKey('cdpPort', '9444');
    assert.equal(numCfg.cdpPort, 9444);

    assert.throws(() => setConfigKey('cdpPort', 'not-a-number'), /sayı olmalıdır/);

    assert.equal(setConfigKey('headless', 'false').headless, false);
    assert.equal(setConfigKey('headless', 'true').headless, true);
    assert.equal(setConfigKey('headless', '1').headless, true);
    assert.equal(setConfigKey('headless', '0').headless, false);

    assert.equal(setConfigKey('outputDir', path.join(tmpHome, 'out')).outputDir, path.join(tmpHome, 'out'));
    assert.equal(setConfigKey('outputDir', 'null').outputDir, null);
    assert.equal(setConfigKey('outputDir', '').outputDir, null);

    assert.throws(() => setConfigKey('nonexistentKey', 'abc'), /Bilinmeyen ayar anahtarı/);
  });

  it('parses duration strings across all supported units and rejects invalid input', () => {
    assert.equal(parseDurationMs(null), null);
    assert.equal(parseDurationMs(undefined), null);
    assert.equal(parseDurationMs('0s'), 0);
    assert.equal(parseDurationMs('5s'), 5_000);
    assert.equal(parseDurationMs('2sec'), 2_000);
    assert.equal(parseDurationMs('30m'), 1_800_000);
    assert.equal(parseDurationMs('1.5 min'), 90_000);
    assert.equal(parseDurationMs('24h'), 86_400_000);
    assert.equal(parseDurationMs('2hr'), 7_200_000);
    assert.equal(parseDurationMs('3'), 10_800_000); // default unit: hours
    assert.equal(parseDurationMs('7d'), 604_800_000);
    assert.equal(parseDurationMs('1day'), 86_400_000);
    assert.equal(parseDurationMs('2w'), 1_209_600_000);
    assert.equal(parseDurationMs('1week'), 604_800_000);

    assert.throws(() => parseDurationMs('invalid'), /Geçersiz süre formatı/);
    assert.throws(() => parseDurationMs('10months'), /Geçersiz süre formatı/);
  });
});
