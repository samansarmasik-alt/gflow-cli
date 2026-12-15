import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  c,
  EXIT_CODES,
  formatBytes,
  printError,
  printJson,
  printTable,
  truncate
} from '../../src/output.js';

describe('src/output.js unit tests', () => {
  let origStdoutWrite;
  let origStderrWrite;
  let origExitCode;
  let origNoColor;
  let stdoutChunks;
  let stderrChunks;

  beforeEach(() => {
    origStdoutWrite = process.stdout.write;
    origStderrWrite = process.stderr.write;
    origExitCode = process.exitCode;
    origNoColor = process.env.NO_COLOR;
    stdoutChunks = [];
    stderrChunks = [];
    process.env.NO_COLOR = '1';
    process.stdout.write = (chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    };
    process.stderr.write = (chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    };
  });

  afterEach(() => {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    process.exitCode = origExitCode;
    if (origNoColor === undefined) {
      delete process.env.NO_COLOR;
    } else {
      process.env.NO_COLOR = origNoColor;
    }
  });

  it('exposes stable EXIT_CODES constants', () => {
    assert.deepEqual(EXIT_CODES, {
      OK: 0,
      ERROR: 1,
      CONFIRMATION_REQUIRED: 2,
      AUTH_REQUIRED: 3,
      NOT_FOUND: 4,
      BROWSER_ERROR: 5
    });
  });

  it('returns plain strings from c() when NO_COLOR is set or stdout is non-TTY', () => {
    assert.equal(c('red', 'hello'), 'hello');
    assert.equal(c('bold', 123), '123');
  });

  it('writes formatted JSON payloads with printJson', () => {
    printJson({ ok: true, count: 2 });
    const out = stdoutChunks.join('');
    assert.deepEqual(JSON.parse(out), { ok: true, count: 2 });
    assert.ok(out.endsWith('\n'));
  });

  it('prints errors in JSON and human-readable text formats and sets exitCode', () => {
    printError('Missing record', {
      json: true,
      code: 'NOT_FOUND',
      details: { id: 'img_9999' },
      exitCode: EXIT_CODES.NOT_FOUND
    });
    assert.equal(process.exitCode, EXIT_CODES.NOT_FOUND);
    assert.deepEqual(JSON.parse(stdoutChunks.join('')), {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Missing record',
      details: { id: 'img_9999' }
    });

    stdoutChunks = [];
    stderrChunks = [];
    printError('Auth expired', {
      json: false,
      details: { hint: 'Run gflow auth login' },
      exitCode: EXIT_CODES.AUTH_REQUIRED
    });
    assert.equal(process.exitCode, EXIT_CODES.AUTH_REQUIRED);
    const errText = stderrChunks.join('');
    assert.match(errText, /Auth expired/);
    assert.match(errText, /Run gflow auth login/);
  });

  it('renders empty and populated tables with ANSI-aware column alignment', () => {
    printTable(['ID', 'Name'], []);
    assert.match(stdoutChunks.join(''), /\(kayıt yok\)/);

    stdoutChunks = [];
    printTable(
      ['ID', 'Status'],
      [
        ['\x1B[36mimg_0001\x1B[39m', 'ok'],
        ['img_0002', null]
      ]
    );
    const lines = stdoutChunks.join('').trim().split('\n');
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^ID\s+Status/);
    assert.match(lines[1], /^─+\s+─+/);
    assert.match(lines[2], /img_0001/);
    assert.match(lines[3], /img_0002/);
  });

  it('truncates long strings and collapses whitespace', () => {
    assert.equal(truncate(''), '');
    assert.equal(truncate(null), '');
    assert.equal(truncate('short   text', 20), 'short text');
    assert.equal(truncate('abcdefghij', 6), 'abcde…');
  });

  it('formats byte sizes cleanly across units', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(-5), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1024), '1.0 KB');
    assert.equal(formatBytes(1024 * 1024 * 2.5), '2.5 MB');
    assert.equal(formatBytes(1024 * 1024 * 1024), '1.0 GB');
  });
});
