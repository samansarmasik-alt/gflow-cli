import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { captureFlowMediaOnPage, upscaleDownloadedAssetsOnPage } from '../src/flow-driver.js';
import { createMediaCaptureController } from '../src/media-capture.js';
import { captureMusicMediaOnPage } from '../src/music-driver.js';

function createFakePage(initialUrl = 'https://labs.google/fx/tools/flow/project/test-project') {
  const listeners = new Map();
  let currentUrl = initialUrl;
  const offCalls = [];
  const goBackCalls = [];

  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      offCalls.push({ event, fn });
      listeners.get(event)?.delete(fn);
    },
    async emit(event, payload) {
      const fns = [...(listeners.get(event) || [])];
      for (const fn of fns) {
        await fn(payload);
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
    offCalls,
    goBackCalls,
    url() {
      return currentUrl;
    },
    setUrl(nextUrl) {
      currentUrl = nextUrl;
    },
    async goBack(opts) {
      goBackCalls.push({ urlBefore: currentUrl, opts });
      currentUrl = initialUrl;
    }
  };
}

function makeFakeResponse({ url, contentType = 'image/png', body = Buffer.alloc(50_000, 1), contentLength } = {}) {
  const headers = {
    'content-type': contentType
  };
  if (contentLength !== undefined) {
    headers['content-length'] = String(contentLength);
  }
  return {
    url: () => url,
    headers: () => headers,
    body: async () => body
  };
}

describe('createMediaCaptureController', () => {
  it('freezes pre-click baseline and captures fast post-click responses arriving within 1s', async () => {
    const page = createFakePage();
    let clock = 10_000;

    const controller = createMediaCaptureController({
      page,
      baselineKeys: ['https://flow.example/img-initial=s400-rw'],
      normalizeKey: (u) => String(u || '').replace(/=[a-zA-Z0-9_-]+$/, ''),
      extractPayload: async (res, { url, key, contentType }) => ({
        url,
        key,
        contentType,
        buffer: await res.body()
      }),
      now: () => clock
    });

    controller.start();

    // Response arriving BEFORE markClick() is recorded in baseline.
    await page.emit(
      'response',
      makeFakeResponse({ url: 'https://flow.example/img-preclick=s800-rw' })
    );
    assert.equal(controller.isBaseline('https://flow.example/img-preclick=s1600-rw'), true);
    assert.equal(controller.getQueueLength(), 0);

    // Click generate -> baseline is now frozen.
    controller.markClick();

    // Fast response arriving 150ms after click must NOT be blacklisted and MUST be captured.
    clock += 150;
    await page.emit(
      'response',
      makeFakeResponse({ url: 'https://flow.example/img-fast=s1600-rw' })
    );

    assert.equal(controller.isBaseline('https://flow.example/img-fast=s1600-rw'), false);
    assert.equal(controller.getQueueLength(), 1);

    const ready = controller.drainReadyCandidates(clock);
    assert.equal(ready.length, 1);
    assert.equal(ready[0].url, 'https://flow.example/img-fast=s1600-rw');

    controller.stop();
    assert.equal(page.listenerCount('response'), 0);
  });

  it('prevents late async res.body() completions from appending buffers after stop()', async () => {
    const page = createFakePage();
    let resolveBody;
    const deferredBody = new Promise((resolve) => {
      resolveBody = resolve;
    });

    const controller = createMediaCaptureController({
      page,
      extractPayload: async (res, { url, key, contentType }) => ({
        url,
        key,
        contentType,
        buffer: await res.body()
      })
    });

    controller.start();
    controller.markClick();

    const pendingEmit = page.emit('response', {
      url: () => 'https://flow.example/img-late.png',
      headers: () => ({ 'content-type': 'image/png' }),
      body: () => deferredBody
    });

    // Stop controller while res.body() is still in flight.
    controller.stop();
    assert.equal(page.listenerCount('response'), 0);

    // Now resolve the late res.body() promise.
    resolveBody(Buffer.alloc(60_000, 7));
    await pendingEmit;

    assert.equal(controller.getQueueLength(), 0);
    assert.deepEqual(controller.drainReadyCandidates(), []);
  });

  it('enforces cooldown and bounded per-URL and per-key retry exhaustion', () => {
    const page = createFakePage();
    let clock = 50_000;

    const controller = createMediaCaptureController({
      page,
      normalizeKey: (u) => String(u || '').replace(/=[a-zA-Z0-9_-]+$/, ''),
      maxAttempts: 2,
      maxKeyAttempts: 3,
      retryCooldownMs: 3000,
      now: () => clock
    });

    const thumbUrl = 'https://flow.example/asset1=s400-rw';
    const fullUrl = 'https://flow.example/asset1=s1600-rw';

    assert.equal(controller.canAttempt(thumbUrl, clock), true);
    const f1 = controller.recordFailure(thumbUrl, { currentTime: clock, reason: 'undersized' });
    assert.equal(f1.exhausted, false);

    // In cooldown for 3000ms.
    assert.equal(controller.canAttempt(thumbUrl, clock + 1500), false);
    assert.equal(controller.canAttempt(thumbUrl, clock + 3000), true);

    clock += 3000;
    const f2 = controller.recordFailure(thumbUrl, { currentTime: clock, reason: 'undersized' });
    assert.equal(f2.urlExhausted, true);
    assert.equal(f2.keyExhausted, false);
    assert.equal(controller.canAttempt(thumbUrl, clock + 10_000), false);

    // Different URL variant for the same key is still allowed until maxKeyAttempts (3).
    assert.equal(controller.canAttempt(fullUrl, clock), true);
    const f3 = controller.recordFailure(fullUrl, { currentTime: clock, reason: 'fetch_failed' });
    assert.equal(f3.keyExhausted, true);
    assert.equal(controller.isExhausted(fullUrl), true);
    assert.equal(controller.canAttempt('https://flow.example/asset1=s2048-rw', clock + 10_000), false);
  });
});

describe('captureFlowMediaOnPage', () => {
  it('detaches response listener when click, polling, download, or file write throws', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-cap-flow-'));
    try {
      // 1) Click throws
      {
        const page = createFakePage();
        await assert.rejects(
          () =>
            captureFlowMediaOnPage({
              page,
              type: 'image',
              modelId: 'nano-banana',
              aspectRatio: '16:9',
              outputDir: tmpDir,
              collectMedia: async () => new Set(),
              clickGenerate: async () => {
                throw new Error('click boom');
              }
            }),
          /click boom/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }

      // 2) Polling (collectMedia) throws
      {
        const page = createFakePage();
        let collectCalls = 0;
        await assert.rejects(
          () =>
            captureFlowMediaOnPage({
              page,
              type: 'image',
              modelId: 'nano-banana',
              aspectRatio: '16:9',
              outputDir: tmpDir,
              domPollDelayMs: 0,
              pollIntervalMs: 1,
              collectMedia: async () => {
                collectCalls += 1;
                if (collectCalls === 1) return new Set();
                throw new Error('poll boom');
              },
              clickGenerate: async () => {}
            }),
          /poll boom/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }

      // 3) Download (fetchMedia) throws
      {
        const page = createFakePage();
        let collectCalls = 0;
        await assert.rejects(
          () =>
            captureFlowMediaOnPage({
              page,
              type: 'image',
              modelId: 'nano-banana',
              aspectRatio: '16:9',
              outputDir: tmpDir,
              domPollDelayMs: 0,
              pollIntervalMs: 1,
              collectMedia: async () => {
                collectCalls += 1;
                return collectCalls === 1 ? new Set() : new Set(['https://flow.example/new=s1600-rw']);
              },
              fetchMedia: async () => {
                throw new Error('fetch boom');
              },
              clickGenerate: async () => {}
            }),
          /fetch boom/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }

      // 4) File write throws
      {
        const page = createFakePage();
        await assert.rejects(
          () =>
            captureFlowMediaOnPage({
              page,
              type: 'image',
              modelId: 'nano-banana',
              aspectRatio: '16:9',
              outputDir: tmpDir,
              collectMedia: async () => new Set(),
              writeFile: () => {
                throw new Error('disk full');
              },
              clickGenerate: async () => {
                await page.emit(
                  'response',
                  makeFakeResponse({ url: 'https://flow.example/fast=s1600-rw' })
                );
              }
            }),
          /disk full/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('captures fast Flow responses arriving within 1s of generate click', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-fast-flow-'));
    try {
      const page = createFakePage();
      let clock = 100_000;

      const downloaded = await captureFlowMediaOnPage({
        page,
        type: 'image',
        modelId: 'nano-banana',
        aspectRatio: '16:9',
        count: 1,
        outputDir: tmpDir,
        assetIds: ['img_fast_1'],
        domPollDelayMs: 3500,
        pollIntervalMs: 5,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        collectMedia: async () => new Set(['https://flow.example/preexisting']),
        clickGenerate: async () => {
          // Response arrives 250ms after click (well under 3500ms).
          clock += 250;
          await page.emit(
            'response',
            makeFakeResponse({
              url: 'https://flow.example/fast-output=s1600-rw',
              contentType: 'image/png',
              body: Buffer.alloc(45_000, 9)
            })
          );
        }
      });

      assert.equal(downloaded.length, 1);
      assert.equal(downloaded[0].assetId, 'img_fast_1');
      assert.equal(downloaded[0].sourceUrl, 'https://flow.example/fast-output=s1600-rw');
      assert.equal(fs.existsSync(downloaded[0].filePath), true);
      assert.equal(page.listenerCount('response'), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops fetching Flow URLs returning null or undersized payloads after retry cap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-retry-flow-'));
    try {
      const page = createFakePage();
      let clock = 200_000;
      const fetchCounts = new Map();

      const downloaded = await captureFlowMediaOnPage({
        page,
        type: 'image',
        modelId: 'nano-banana',
        aspectRatio: '1:1',
        count: 1,
        outputDir: tmpDir,
        timeoutMs: 30_000,
        domPollDelayMs: 0,
        pollIntervalMs: 1500,
        maxAttempts: 3,
        retryCooldownMs: 3000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        collectMedia: async (_p, _t, opts) => {
          if (opts?.includeAll) return new Set();
          return new Set([
            'https://flow.example/broken-null=s1600-rw',
            'https://flow.example/too-small=s1600-rw'
          ]);
        },
        fetchMedia: async (_p, url) => {
          fetchCounts.set(url, (fetchCounts.get(url) || 0) + 1);
          if (url.includes('broken-null')) return null;
          return { contentType: 'image/png', buffer: Buffer.alloc(1024, 1) };
        },
        clickGenerate: async () => {}
      });

      assert.equal(downloaded.length, 0);
      assert.equal(fetchCounts.get('https://flow.example/broken-null=s1600-rw'), 3);
      assert.equal(fetchCounts.get('https://flow.example/too-small=s1600-rw'), 3);
      assert.equal(page.listenerCount('response'), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('captureMusicMediaOnPage', () => {
  it('detaches response listener when click, polling, or download throws', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-cap-music-'));
    try {
      // 1) Click throws
      {
        const page = createFakePage('https://flowmusic.app/');
        await assert.rejects(
          () =>
            captureMusicMediaOnPage({
              context: {},
              page,
              modelId: 'lyria-3.5',
              outputDir: tmpDir,
              collectAudio: async () => new Set(),
              clickGenerate: async () => {
                throw new Error('music click failed');
              }
            }),
          /music click failed/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }

      // 2) Polling throws
      {
        const page = createFakePage('https://flowmusic.app/');
        let calls = 0;
        await assert.rejects(
          () =>
            captureMusicMediaOnPage({
              context: {},
              page,
              modelId: 'lyria-3.5',
              outputDir: tmpDir,
              domPollDelayMs: 0,
              pollIntervalMs: 1,
              collectAudio: async () => {
                calls += 1;
                if (calls === 1) return new Set();
                throw new Error('music poll failed');
              },
              clickGenerate: async () => {}
            }),
          /music poll failed/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }

      // 3) Download throws
      {
        const page = createFakePage('https://flowmusic.app/');
        await assert.rejects(
          () =>
            captureMusicMediaOnPage({
              context: {},
              page,
              modelId: 'lyria-3.5',
              outputDir: tmpDir,
              collectAudio: async () => new Set(),
              downloadAudio: async () => {
                throw new Error('audio download failed');
              },
              clickGenerate: async () => {
                await page.emit(
                  'response',
                  makeFakeResponse({
                    url: 'https://media.flowmusic.app/clips/track-1.m4a',
                    contentType: 'audio/mp4'
                  })
                );
              }
            }),
          /audio download failed/
        );
        assert.equal(page.offCalls.length, 1);
        assert.equal(page.listenerCount('response'), 0);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('captures fast Music responses arriving within 1s of generate click', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-fast-music-'));
    try {
      const page = createFakePage('https://flowmusic.app/');
      let clock = 300_000;

      const downloaded = await captureMusicMediaOnPage({
        context: {},
        page,
        modelId: 'lyria-3.5',
        count: 1,
        outputDir: tmpDir,
        assetIds: ['mus_fast_1'],
        domPollDelayMs: 3000,
        pollIntervalMs: 5,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        collectAudio: async () => new Set(['https://media.flowmusic.app/clips/old.m4a']),
        downloadAudio: async (_ctx, _p, url) => ({
          contentType: 'audio/mp4',
          buffer: Buffer.alloc(30_000, 3),
          url
        }),
        clickGenerate: async () => {
          clock += 200;
          await page.emit(
            'response',
            makeFakeResponse({
              url: 'https://media.flowmusic.app/clips/fast-track.m4a',
              contentType: 'audio/mp4'
            })
          );
        }
      });

      assert.equal(downloaded.length, 1);
      assert.equal(downloaded[0].assetId, 'mus_fast_1');
      assert.equal(downloaded[0].sourceUrl, 'https://media.flowmusic.app/clips/fast-track.m4a');
      assert.equal(fs.existsSync(downloaded[0].filePath), true);
      assert.equal(page.listenerCount('response'), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops downloading failing or undersized Music URLs after retry cap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gflow-retry-music-'));
    try {
      const page = createFakePage('https://flowmusic.app/');
      let clock = 400_000;
      const downloadCounts = new Map();

      const nullUrl = 'https://media.flowmusic.app/clips/broken-null.m4a';
      const smallUrl = 'https://media.flowmusic.app/clips/too-small.m4a';
      let collectCalls = 0;

      const downloaded = await captureMusicMediaOnPage({
        context: {},
        page,
        modelId: 'lyria-3.5',
        count: 1,
        outputDir: tmpDir,
        timeoutMs: 30_000,
        domPollDelayMs: 0,
        pollIntervalMs: 1500,
        maxAttempts: 3,
        retryCooldownMs: 3000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        collectAudio: async () => {
          collectCalls += 1;
          if (collectCalls === 1) return new Set();
          return new Set([nullUrl, smallUrl]);
        },
        downloadAudio: async (_ctx, _p, url) => {
          downloadCounts.set(url, (downloadCounts.get(url) || 0) + 1);
          if (url === nullUrl) return null;
          return { contentType: 'audio/mp4', buffer: Buffer.alloc(1000, 2) };
        },
        clickGenerate: async () => {
          await page.emit(
            'response',
            makeFakeResponse({ url: nullUrl, contentType: 'audio/mp4' })
          );
        }
      });

      assert.equal(downloaded.length, 0);
      assert.equal(downloadCounts.get(nullUrl), 3);
      assert.equal(downloadCounts.get(smallUrl), 3);
      assert.equal(page.listenerCount('response'), 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('upscaleDownloadedAssetsOnPage navigation guard', () => {
  it('skips page.goBack() when openAssetDetailByUrl returns false and still upscales subsequent items', async () => {
    const page = createFakePage('https://labs.google/fx/tools/flow/project/workspace-1');
    const sleeps = [];
    const unlinked = [];

    const downloaded = [
      {
        assetId: 'img_1',
        filePath: '/tmp/img_1.png',
        mimeType: 'image/png',
        sourceUrl: 'https://flow.example/img1=s1600-rw'
      },
      {
        assetId: 'img_2',
        filePath: '/tmp/img_2.png',
        mimeType: 'image/png',
        sourceUrl: 'https://flow.example/img2=s1600-rw'
      }
    ];

    await upscaleDownloadedAssetsOnPage({
      page,
      downloaded,
      tier: '4K',
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      unlinkFile: (p) => {
        unlinked.push(p);
      },
      openAssetDetail: async (p, url) => {
        if (url.includes('img1')) {
          return false; // Failed to open; stays on workspace URL.
        }
        p.setUrl('https://labs.google/fx/tools/flow/project/workspace-1/edit/img2');
        return true;
      },
      downloadUpscaled: async (_p, { targetPath }) => ({
        filePath: targetPath.replace(/\.png$/, '.jpg'),
        suggestedFilename: 'img_2.jpg'
      })
    });

    // goBack() called ONLY for img_2, never for img_1.
    assert.equal(page.goBackCalls.length, 1);
    assert.match(page.goBackCalls[0].urlBefore, /\/edit\/img2$/);
    assert.equal(sleeps.length, 1);
    assert.equal(page.url(), 'https://labs.google/fx/tools/flow/project/workspace-1');

    // img_1 stayed intact; img_2 was upscaled.
    assert.equal(downloaded[0].upscaled, undefined);
    assert.equal(downloaded[0].filePath, '/tmp/img_1.png');
    assert.equal(downloaded[1].upscaled, true);
    assert.equal(downloaded[1].filePath, '/tmp/img_2.jpg');
    assert.deepEqual(unlinked, ['/tmp/img_2.png']);
  });

  it('calls page.goBack() when navigation to /edit/ succeeds even if downloadUpscaled throws', async () => {
    const page = createFakePage('https://labs.google/fx/tools/flow/project/workspace-1');
    const downloaded = [
      {
        assetId: 'img_1',
        filePath: '/tmp/img_1.png',
        mimeType: 'image/png',
        sourceUrl: 'https://flow.example/img1=s1600-rw'
      }
    ];

    await upscaleDownloadedAssetsOnPage({
      page,
      downloaded,
      tier: '2K',
      sleep: async () => {},
      openAssetDetail: async (p) => {
        p.setUrl('https://labs.google/fx/tools/flow/project/workspace-1/edit/img1');
        return true;
      },
      downloadUpscaled: async () => {
        throw new Error('download menu missing');
      }
    });

    assert.equal(page.goBackCalls.length, 1);
    assert.equal(page.url(), 'https://labs.google/fx/tools/flow/project/workspace-1');
    assert.equal(downloaded[0].upscaled, undefined);
  });
});
