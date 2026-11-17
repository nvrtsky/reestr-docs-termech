import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

const dir = 'docs/evidence/onboarding-20261005/public-final';
const evidence = { mode: 'actual_public_https_noauth', sdkFaked: false, apiMocked: false, apiWrites: [], runtimeErrors: [], mediaResponses: [], checks: [] };
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', error => evidence.runtimeErrors.push(error.message));
page.on('response', response => {
  const url = new URL(response.url());
  if (url.hostname === 'app.navrotsky.ru' && url.pathname.startsWith('/help/reestr-documents/')) evidence.mediaResponses.push({ path: url.pathname, status: response.status(), contentType: response.headers()['content-type'] });
});
await page.route('https://reestr.navrotsky.ru/api/v1/registry/**', route => {
  if (route.request().method() !== 'GET') { evidence.apiWrites.push(route.request().method()); return route.abort(); }
  return route.continue();
});
async function play(video) {
  await video.scrollIntoViewIfNeeded(); const box = await video.boundingBox();
  await video.click({ position: { x: 24, y: box.height - (box.width < 320 ? 48 : 18) } });
  await expect.poll(() => video.evaluate(v => !v.paused)).toBe(true);
}
await mkdir(dir, { recursive: true });
try {
  await page.goto('https://reestr.navrotsky.ru/', { waitUntil: 'domcontentloaded' });
  const frame = page.frameLocator('iframe.legacy-registry');
  await frame.locator('[data-registry-help-entry]').waitFor();
  await expect(frame.locator('[data-registry-start-block]')).toHaveCount(0);
  await frame.locator('[data-registry-help-entry]').click();
  const video = frame.locator('[data-registry-intro-video]');
  await expect(video).toBeVisible();
  assert.equal(await video.evaluate(v => v.paused && !v.autoplay && v.controls && v.preload === 'none'), true);
  await frame.locator('[data-registry-guide-start]').click();
  await expect(frame.locator('[data-registry-guide-active]')).toHaveAttribute('data-registry-guide', 'help');
  await frame.locator('[data-registry-guide-next]').click();
  await frame.locator('[data-registry-open-faq]').click();
  await frame.locator('[data-registry-materials-ack]').click();
  await expect(frame.locator('[data-registry-help-dialog]')).toHaveCount(0);
  await expect(frame.locator('[data-registry-start-block]')).toBeVisible();
  evidence.checks.push('unauthenticated Help opens manually, no tour/autoplay; available guide and explicit FAQ acknowledgement alone do not hide block');
  await play(video);
  await expect.poll(() => video.evaluate(v => v.currentTime > 1)).toBe(true);
  evidence.duration = await video.evaluate(v => v.duration);
  await expect.poll(() => video.evaluate(v => v.textTracks[0]?.cues?.length || 0)).toBeGreaterThan(0);
  evidence.captions = await video.evaluate(v => ({ tracks: v.textTracks.length, cueCount: v.textTracks[0].cues.length, language: v.textTracks[0].language, mode: v.textTracks[0].mode }));
  await video.evaluate(v => { v.currentTime = v.duration - 0.2; });
  await expect.poll(() => video.evaluate(v => v.ended), { timeout: 10000 }).toBe(true);
  await expect(frame.locator('[data-registry-start-block]')).toBeVisible();
  await expect(video).toBeVisible();
  evidence.checks.push('actual native seeking to end does not credit full watch or hide block');
  await video.evaluate(v => { v.currentTime = 0; });
  const started = Date.now(); await play(video);
  await expect.poll(() => video.evaluate(v => v.currentTime >= v.duration - 1), { timeout: 90000 }).toBe(true);
  evidence.nativePlayback = await video.evaluate(v => ({ currentTime: v.currentTime, duration: v.duration, playbackRate: v.playbackRate, decodedFrames: v.getVideoPlaybackQuality().totalVideoFrames, playedRanges: Array.from({ length: v.played.length }, (_, i) => [v.played.start(i), v.played.end(i)]) }));
  await expect(frame.locator('[data-registry-start-block]')).toHaveCount(0, { timeout: 10000 });
  evidence.fullWatchElapsedSeconds = (Date.now() - started) / 1000;
  assert.ok(evidence.fullWatchElapsedSeconds >= evidence.duration - 1);
  assert.ok(evidence.nativePlayback.decodedFrames > 0);
  await expect(frame.locator('[data-registry-help-entry]')).toBeFocused();
  await frame.locator('[data-registry-help-entry]').click();
  await expect(frame.locator('[data-registry-start-block]')).toBeVisible();
  await expect(frame.locator('[data-registry-guide-dialog]')).toHaveCount(0);
  await frame.locator('[data-registry-video-toggle]').click();
  assert.equal(await video.evaluate(v => v.paused && !v.autoplay), true);
  evidence.checks.push('normal-rate published full MP4 watch + guide + explicit acknowledgement auto-hide; manual reopening stays paused');
  evidence.anonymousStoredPreferences = await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter(key => key.startsWith('registry.help.')).length);
  assert.equal(evidence.anonymousStoredPreferences, 0);
  assert.deepEqual(evidence.apiWrites, []); assert.deepEqual(evidence.runtimeErrors, []);
  await page.screenshot({ path: `${dir}/05-public-video-reopened.png` });
  evidence.status = 'passed';
} catch (error) {
  evidence.status = 'failed'; evidence.failure = error.message;
  await page.screenshot({ path: `${dir}/public-video-failure.png` }).catch(() => {});
} finally {
  await writeFile(`${dir}/video-public.json`, JSON.stringify(evidence, null, 2) + '\n');
  await browser.close(); console.log(JSON.stringify(evidence, null, 2));
}
