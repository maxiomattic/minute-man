// Network conditions for the end-to-end tests: offline, slow 3G and flaky (requests fail at random).
// API calls come from the page (the service worker never handles /api/), so page.route sees them all.

/** Chrome's "Slow 3G" preset: 400 ms round trips, about 50 KB/s down and up. */
export async function slow3g(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 400, downloadThroughput: (500 * 1024) / 8 * 0.8, uploadThroughput: (500 * 1024) / 8 * 0.8,
  });
  return cdp;
}

/** No connection at all (fetch fails, navigator.onLine is false, the 'offline' event fires). */
export const offline = (context) => context.setOffline(true);
export const online = (context) => context.setOffline(false);

/**
 * Fail a share of API requests (seeded, so a failing run can be repeated): each one either never
 * reaches the server (connection drop) or, half the time, reaches it and the answer is lost on the way
 * back, which is what makes retries dangerous without idempotency keys.
 * Returns stats: { total, dropped, lostReplies }.
 */
export async function flaky(page, { rate = 0.3, seed = 7, match = /\/api\// } = {}) {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const stats = { total: 0, dropped: 0, lostReplies: 0 };
  await page.route(match, async (route) => {
    stats.total++;
    if (rand() >= rate) return route.continue();
    if (rand() < 0.5) { stats.dropped++; return route.abort('connectionreset'); }
    stats.lostReplies++;
    await route.fetch().catch(() => {}); // the server got it...
    return route.abort('connectionreset'); // ...but the phone never hears back
  });
  return stats;
}

/** Hold matching requests until release() is called (to test cancelling and slow answers). */
export async function hold(page, match) {
  const waiting = [];
  await page.route(match, (route) => new Promise((resolve) => waiting.push(() => resolve(route.continue()))));
  return { release: () => waiting.splice(0).forEach((go) => go()), count: () => waiting.length };
}
