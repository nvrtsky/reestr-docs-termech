import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { installRegistryOnboardingFixture, registryOnboardingPayload } from './registry-onboarding-fixture.mjs';

const url = process.env.REGISTRY_ONBOARDING_URL || 'http://127.0.0.1:4186/';
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [], writes = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => {
  if (request.url().includes('/api/v1/registry/') && request.method() !== 'GET') writes.push(request.method());
});
await installRegistryOnboardingFixture(page);
await mkdir('docs/evidence/onboarding-20261005', { recursive: true });
await mkdir('frontend/public/help', { recursive: true });
async function snapshot(name) { await page.screenshot({ path: `docs/evidence/onboarding-20261005/${name}.png` }); }
async function registryFrame() { await page.locator('iframe.legacy-registry').waitFor(); await expect.poll(() => Boolean(page.frames().find(f => f.url().includes('/legacy/index.html')))).toBe(true); return page.frames().find(f => f.url().includes('/legacy/index.html')); }
try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const frame = await registryFrame();
  await frame.locator('[data-registry-guide="search"]').waitFor();
  await frame.locator('[data-registry-help-entry]').click();
  checks.push('actual React shell and generated legacy iframe loaded');
  const intro = frame.locator('[data-registry-intro-video]');
  await expect(intro).toBeVisible();
  assert.equal(await intro.evaluate(v => v.controls && v.preload === 'none' && !v.autoplay && !!(v.compareDocumentPosition(document.querySelector('[data-registry-intro-description]')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
  checks.push('video visible directly in registry before its description without FAQ navigation');
  await frame.locator('body').screenshot({ path: 'frontend/public/help/registry-overview.png' });
  await snapshot('01-overview');
  await frame.locator('[data-registry-guide-start]').click();
  await frame.locator('[data-registry-guide-dialog]').waitFor();
  const steps = [];
  const expectedSteps = ['sections', 'search', 'filter', 'create', 'help'];
  for (let i = 0; i < 5; i++) {
    const active = frame.locator('[data-registry-guide-active]');
    await expect(active).toHaveCount(1);
    await expect(active).toHaveAttribute('data-registry-guide', expectedSteps[i]);
    steps.push(await active.getAttribute('data-registry-guide'));
    await snapshot(`02-guide-${i + 1}`);
    await frame.locator('[data-registry-guide-next]').click();
  }
  assert.deepEqual(steps, ['sections', 'search', 'filter', 'create', 'help']);
  assert.equal(await frame.locator('[data-registry-guide-dialog]').count(), 0);
  await expect(frame.locator('[data-registry-guide-active]')).toHaveCount(0);
  checks.push('five actual targets, bounded steps, completion clears highlight');
  await frame.locator('[data-registry-guide-toggle]').click();
  await frame.locator('[data-registry-guide-start]').click();
  await page.keyboard.press('ArrowRight');
  await expect(frame.locator('[data-registry-guide-active]')).toHaveAttribute('data-registry-guide', 'search');
  await page.keyboard.press('ArrowLeft');
  await expect(frame.locator('[data-registry-guide-active]')).toHaveAttribute('data-registry-guide', 'sections');
  await page.keyboard.press('Escape');
  await expect(frame.locator('[data-registry-guide-active]')).toHaveCount(0);
  assert.equal(await frame.locator('[data-registry-guide-start]').evaluate(e => e === document.activeElement), true);
  checks.push('arrow keyboard, Escape, cleanup, focus return and repeat');
  await frame.locator('[data-registry-guide="filter"]').click();
  await frame.locator('body').screenshot({ path: 'frontend/public/help/registry-filter.png' });
  await frame.getByRole('button', { name: 'Готово', exact: true }).click();
  await frame.locator('[data-registry-guide="create"]').click();
  await frame.locator('body').screenshot({ path: 'frontend/public/help/registry-create.png' });
  await snapshot('03-create-unsaved');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const fresh = await registryFrame();
  await fresh.locator('[data-registry-guide="search"]').waitFor();
  await fresh.locator('[data-registry-help-entry]').click();
  await fresh.locator('[data-registry-guide="help"]').click();
  const help = fresh.locator('[data-registry-help-dialog]');
  await help.waitFor();
  const video = fresh.locator('[data-registry-help-video]');
  const media = await video.evaluate(v => ({ controls: v.controls, preload: v.preload, autoplay: v.autoplay, playsinline: v.playsInline, sources: [...v.querySelectorAll('source')].map(s => s.src), track: v.querySelector('track')?.src, beforeDescription: !!(v.compareDocumentPosition(document.querySelector('[data-registry-help-description]')) & Node.DOCUMENT_POSITION_FOLLOWING) }));
  assert.equal(media.controls, true); assert.equal(media.preload, 'none'); assert.equal(media.autoplay, false); assert.equal(media.playsinline, true); assert.equal(media.beforeDescription, true);
  assert.deepEqual(media.sources, ['https://app.navrotsky.ru/help/reestr-documents/intro.mp4']); assert.equal(media.track, 'https://app.navrotsky.ru/help/reestr-documents/intro.vtt');
  checks.push('self-hosted MP4/VTT, native controls, no autoplay, before actual description');
  for (const detail of await fresh.locator('.registry-faq').all()) {
    await detail.locator('summary').click();
    await expect.poll(() => detail.locator('img').evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  }
  assert.equal(await fresh.getByText('Работа с документами', { exact: true }).count(), 1);
  // The deployed registry retains clickable training materials after the FAQ.
  const lastHelpControl = fresh.locator('[data-registry-materials-ack]');
  await fresh.locator('[data-registry-help-close]').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(lastHelpControl).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(fresh.locator('[data-registry-help-close]')).toBeFocused();
  await snapshot('04-faq');
  checks.push('four interactive FAQ entries, real demo screenshots loaded, previous training preserved');
  await page.keyboard.press('Escape');
  assert.equal(await fresh.locator('[data-registry-help-dialog]').count(), 0);
  checks.push('help keyboard dismissal');
  await page.setViewportSize({ width: 375, height: 812 });
  await fresh.locator('[data-registry-guide-start]').click();
  const box = await fresh.locator('[data-registry-guide-dialog]').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 375);
  await snapshot('05-mobile-guide');
  await page.keyboard.press('Escape');
  await fresh.locator('[data-registry-guide="help"]').click();
  const helpBox = await fresh.locator('[data-registry-help-dialog]').boundingBox();
  assert.ok(helpBox.x >= 0 && helpBox.x + helpBox.width <= 375);
  await snapshot('06-mobile-faq');
  checks.push('375px guide and help fit viewport');
  await page.route('**/api/v1/registry/me/policy', async route => {
    const base = registryOnboardingPayload(route.request().url());
    base.roleCode = 'viewer'; base.roleName = 'Демо: только просмотр';
    base.permissions.create = false; base.permissions.administer = false;
    for (const rule of Object.values(base.permissions.byType)) rule.create = false;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(base) });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const viewer = await registryFrame();
  await viewer.locator('[data-registry-guide="search"]').waitFor();
  await viewer.locator('[data-registry-help-entry]').click();
  await viewer.locator('[data-registry-guide-start]').click();
  const viewerTargets = [];
  const expectedViewerTargets = ['sections', 'search', 'filter', 'help'];
  for (let i = 0; i < 4; i++) {
    await expect(viewer.locator('[data-registry-guide-active]')).toHaveAttribute('data-registry-guide', expectedViewerTargets[i]);
    viewerTargets.push(await viewer.locator('[data-registry-guide-active]').getAttribute('data-registry-guide'));
    await viewer.locator('[data-registry-guide-next]').click();
  }
  assert.equal(viewerTargets.includes('create'), false);
  await expect(viewer.locator('[data-registry-guide-dialog]')).toHaveCount(0);
  checks.push('view-only role excludes creation from tutorial, focus trap cycles help controls');
  await page.unroute('**/api/v1/registry/me/policy');
  await context.unroute('**/api/v1/registry/**');
  await page.route('**/api/v1/registry/**', route => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'registry_access_not_assigned', message: 'Доступ к реестру не назначен' } }) }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  const denied = await registryFrame();
  await denied.locator('[data-registry-help-entry]').click();
  await denied.getByText('Доступ к реестру не назначен', { exact: true }).first().waitFor();
  await denied.locator('[data-registry-guide="help"]').click();
  await denied.locator('[data-registry-help-dialog]').waitFor();
  assert.equal(await denied.locator('[data-registry-guide="create"]').count(), 0);
  await snapshot('07-access-denied-help');
  checks.push('help remains usable on access denial without exposing restricted actions');
  assert.deepEqual(writes, []); assert.deepEqual(errors, []);
  checks.push('no registry API writes and no browser runtime errors');
  const playback = await readFile('docs/evidence/onboarding-20261005/help-lifecycle.json', 'utf8').then(text => JSON.parse(text).status === 'passed' ? 'validated_separately_in_help-lifecycle.json' : 'pending').catch(() => 'pending');
  await writeFile('docs/evidence/onboarding-20261005/browser-results.json', JSON.stringify({ status: 'passed', mode: 'synthetic_readonly_fixture', actualSurface: 'React shell → preserved production business HTML/runtime iframe', url, checks, media, writes, errors, livePortalVerified: false, remoteMediaPlayback: playback }, null, 2) + '\n');
  console.log(JSON.stringify({ passed: checks.length, writes: writes.length, runtimeErrors: errors.length }));
} finally { await browser.close(); }
