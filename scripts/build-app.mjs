import { registryBasisOverlay } from './registry-basis-overlay.mjs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDirectory, '..');
const sourceRoot = path.join(root, 'src', 'app');
const fragmentRoot = path.join(sourceRoot, 'fragments');
const assetRoot = path.join(sourceRoot, 'assets');
const outputRoots = [
  path.join(root, 'app'),
  path.join(root, 'frontend', 'public', 'legacy'),
];

const fragmentNames = (await readdir(fragmentRoot))
  .filter((name) => name.endsWith('.html') || name.endsWith('.js'))
  .sort();

if (fragmentNames.length !== 6) {
  throw new Error(`Expected 6 app fragments, found ${fragmentNames.length}.`);
}

const fragments = await Promise.all(
  fragmentNames.map((name) => readFile(path.join(fragmentRoot, name), 'utf8')),
);
const assetNames = await readdir(assetRoot);

// Keep the asset names already used by the deployed legacy iframe. Extensionless
// scripts fail with nginx's nosniff policy; these six fonts were likewise given
// explicit names in the deployed frontend. All file bytes remain unchanged.
const deployedAssetNames = new Map([
  ['8806a829-aaac-4231-912d-276bb4fddfa4', '8806a829-aaac-4231-912d-276bb4fddfa4.js'],
  ...[
    '2d7a279b-40c0-4f8e-9ff7-d8952e8cb693',
    '31efea23-8e0e-4a43-bcd0-0ac1abcfc94f',
    '490b628c-b43b-47a5-9bc5-0e57b9a14a91',
    '6a110c9e-a04f-4f9b-a918-95d37b75d5a9',
    'abdb1960-8210-47de-8656-f70ca00658ea',
    'b96a584d-70cf-40e2-b576-0e6304b8d6ca',
  ].map(name => [name, `${name}.woff2`]),
]);
let html = fragments.join('');
for (const [sourceName, deployedName] of deployedAssetNames) {
  if (!assetNames.includes(sourceName)) throw new Error(`Missing legacy asset ${sourceName}.`);
  html = html.replaceAll(`"${sourceName}"`, `"${deployedName}"`);
}
const productionBaseline = path.join(sourceRoot, 'production', 'legacy-baseline-20261005.html');
const preserveProduction = await stat(productionBaseline).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
if (preserveProduction) {
  await import('./build-registry-production-onboarding.mjs');
  html = await readFile(path.join(outputRoots[0], 'index.html'), 'utf8');
}

// Feedback overlay is based on the current deployed app, preserving installed features.
const feedbackBaseline = path.join(sourceRoot, 'production', 'legacy-baseline-20261019.html');
const hasFeedbackBaseline = await stat(feedbackBaseline).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
if (hasFeedbackBaseline) {
  const { registryFeedbackOverlay } = await import('./registry-feedback-overlay.mjs');
  html = registryBasisOverlay(registryFeedbackOverlay(await readFile(feedbackBaseline, 'utf8')));
}

const commentsBaseline=path.join(root,'deploy/production/overlays/comments-20261204/index.html');
html=await readFile(commentsBaseline,'utf8');

for (const outputRoot of outputRoots) {
  await mkdir(outputRoot, { recursive: true });
  await writeFile(path.join(outputRoot, 'index.html'), html, 'utf8');

  await Promise.all(
    assetNames.map((name) =>
      copyFile(
        (preserveProduction || hasFeedbackBaseline) && name === '8806a829-aaac-4231-912d-276bb4fddfa4'
          ? path.join(sourceRoot, 'production', hasFeedbackBaseline ? 'runtime-20261019.js' : 'runtime-20261005.js')
          : path.join(assetRoot, name),
        path.join(outputRoot, deployedAssetNames.get(name) || name),
      ),
    ),
  );
}

console.log(`Working app assembled in ${outputRoots.join(' and ')}`);
