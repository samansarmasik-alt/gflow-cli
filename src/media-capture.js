/**
 * Shared Playwright media capture controller for Flow and Music drivers.
 *
 * Responsibilities:
 * - Guaranteed `page.on('response')` / `page.off('response')` lifecycle via `withCapture` / `stop`
 * - Guarding late async `extractPayload` (`res.body()`) resolutions after `stop()`
 * - Freezing the pre-click baseline so post-click fast outputs are never blacklisted
 * - Bounded per-URL and per-key retry tracking with cooldown and exhaustion
 */

export function createMediaCaptureController({
  page,
  baselineKeys = [],
  normalizeKey = (url) => String(url || ''),
  matchResponse = () => true,
  extractPayload = null,
  maxAttempts = 3,
  maxKeyAttempts = null,
  retryCooldownMs = 3000,
  now = () => Date.now()
} = {}) {
  const effectiveMaxAttempts = Math.max(1, Number(maxAttempts) || 1);
  const effectiveMaxKeyAttempts = Math.max(
    effectiveMaxAttempts,
    Number(maxKeyAttempts) || effectiveMaxAttempts * 2
  );
  const effectiveCooldownMs = Math.max(0, Number(retryCooldownMs) || 0);

  const baseline = new Set();
  for (const item of baselineKeys || []) {
    const key = normalizeKey(item);
    if (key) baseline.add(key);
  }

  let baselineFrozen = false;
  let clickedAt = 0;
  let attached = false;
  let stopped = false;

  const capturedKeys = new Set();
  const queuedItems = [];
  const queuedUrls = new Set();
  const urlRetries = new Map();
  const keyRetries = new Map();
  const exhaustedUrls = new Set();
  const exhaustedKeys = new Set();

  const responseHandler = async (res) => {
    try {
      if (stopped) return;
      if (!matchResponse(res)) return;

      const url = typeof res.url === 'function' ? res.url() : '';
      const key = normalizeKey(url);
      if (!url || !key) return;

      if (baseline.has(key) || capturedKeys.has(key)) return;

      // Record preexisting lazy-loaded assets ONLY before the generate click.
      if (!baselineFrozen) {
        baseline.add(key);
        return;
      }

      if (exhaustedUrls.has(url) || exhaustedKeys.has(key)) return;
      if (queuedUrls.has(url)) return;

      const headers = typeof res.headers === 'function' ? res.headers() || {} : {};
      const contentType = String(headers['content-type'] || '').toLowerCase();

      let item;
      if (typeof extractPayload === 'function') {
        item = await extractPayload(res, { url, key, contentType, headers });
        if (stopped || !item) return;
      } else {
        item = { url, key, contentType };
      }

      // Re-check invariants after async payload extraction.
      if (
        stopped ||
        baseline.has(key) ||
        capturedKeys.has(key) ||
        exhaustedUrls.has(url) ||
        exhaustedKeys.has(key) ||
        queuedUrls.has(url)
      ) {
        return;
      }

      queuedUrls.add(url);
      queuedItems.push(item);
    } catch {
      // Ignore transient Playwright response inspection errors
    }
  };

  function start() {
    if (stopped || attached) return;
    if (page && typeof page.on === 'function') {
      page.on('response', responseHandler);
      attached = true;
    }
  }

  function markClick() {
    baselineFrozen = true;
    clickedAt = now();
    return clickedAt;
  }

  function stop() {
    stopped = true;
    if (attached && page && typeof page.off === 'function') {
      page.off('response', responseHandler);
      attached = false;
    }
    queuedItems.length = 0;
    queuedUrls.clear();
  }

  async function withCapture(fn) {
    start();
    try {
      return await fn(controller);
    } finally {
      stop();
    }
  }

  function canAttempt(url, currentTime = now()) {
    const key = normalizeKey(url);
    if (!url || !key) return false;
    if (baseline.has(key) || capturedKeys.has(key)) return false;
    if (exhaustedUrls.has(url) || exhaustedKeys.has(key)) return false;

    const urlState = urlRetries.get(url);
    if (urlState && currentTime < urlState.nextAttemptAt) return false;

    return true;
  }

  function recordFailure(url, { currentTime = now(), reason = 'fetch_failed' } = {}) {
    const key = normalizeKey(url);
    if (!url || !key) {
      return {
        exhausted: true,
        urlExhausted: true,
        keyExhausted: true,
        urlAttempts: 0,
        keyAttempts: 0,
        nextAttemptAt: Infinity
      };
    }

    const prevUrl = urlRetries.get(url) || { attempts: 0, nextAttemptAt: 0, lastReason: null };
    const urlAttempts = prevUrl.attempts + 1;
    const urlExhausted = urlAttempts >= effectiveMaxAttempts;
    const nextAttemptAt = urlExhausted ? Infinity : currentTime + effectiveCooldownMs;

    urlRetries.set(url, {
      attempts: urlAttempts,
      nextAttemptAt,
      lastReason: reason
    });
    if (urlExhausted) {
      exhaustedUrls.add(url);
    }

    const prevKey = keyRetries.get(key) || { attempts: 0, lastReason: null };
    const keyAttempts = prevKey.attempts + 1;
    const keyExhausted = keyAttempts >= effectiveMaxKeyAttempts;

    keyRetries.set(key, {
      attempts: keyAttempts,
      lastReason: reason
    });
    if (keyExhausted) {
      exhaustedKeys.add(key);
    }

    return {
      exhausted: urlExhausted || keyExhausted,
      urlExhausted,
      keyExhausted,
      urlAttempts,
      keyAttempts,
      nextAttemptAt
    };
  }

  function markCaptured(urlOrKey) {
    const key = normalizeKey(urlOrKey);
    if (!key) return;
    capturedKeys.add(key);
    urlRetries.delete(urlOrKey);
    keyRetries.delete(key);
  }

  function drainReadyCandidates(currentTime = now()) {
    const ready = [];
    const remaining = [];

    for (const item of queuedItems) {
      const key = item.key || normalizeKey(item.url);
      if (
        !item.url ||
        !key ||
        baseline.has(key) ||
        capturedKeys.has(key) ||
        exhaustedUrls.has(item.url) ||
        exhaustedKeys.has(key)
      ) {
        queuedUrls.delete(item.url);
        continue;
      }

      if (!canAttempt(item.url, currentTime)) {
        remaining.push(item);
        continue;
      }

      queuedUrls.delete(item.url);
      ready.push(item);
    }

    queuedItems.length = 0;
    for (const item of remaining) {
      queuedItems.push(item);
    }

    return ready;
  }

  function requeueCandidate(item) {
    if (stopped || !item || !item.url) return false;
    const key = item.key || normalizeKey(item.url);
    if (
      !key ||
      baseline.has(key) ||
      capturedKeys.has(key) ||
      exhaustedUrls.has(item.url) ||
      exhaustedKeys.has(key) ||
      queuedUrls.has(item.url)
    ) {
      return false;
    }
    queuedUrls.add(item.url);
    queuedItems.push(item);
    return true;
  }

  const controller = {
    start,
    markClick,
    stop,
    withCapture,
    canAttempt,
    recordFailure,
    markCaptured,
    drainReadyCandidates,
    requeueCandidate,
    isBaseline: (urlOrKey) => baseline.has(normalizeKey(urlOrKey)),
    isCaptured: (urlOrKey) => capturedKeys.has(normalizeKey(urlOrKey)),
    isExhausted: (url) => exhaustedUrls.has(url) || exhaustedKeys.has(normalizeKey(url)),
    isStopped: () => stopped,
    isAttached: () => attached,
    getClickedAt: () => clickedAt,
    getQueueLength: () => queuedItems.length,
    getBaselineSnapshot: () => new Set(baseline),
    handler: responseHandler
  };

  return controller;
}
