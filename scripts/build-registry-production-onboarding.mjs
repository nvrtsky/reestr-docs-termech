import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = text => createHash('sha256').update(text).digest('hex');
const baseline = await readFile(path.join(root, 'src/app/production/legacy-baseline-20261005.html'), 'utf8');
assert.equal(sha(baseline), '315cb1665d4b175b753094370b4c0b8f717f57665b448409838e9633bcaf0d5a', 'Production baseline changed; review the new baseline before overlaying it.');
const runtime = await readFile(path.join(root, 'src/app/production/runtime-20261005.js'));
assert.equal(sha(runtime), 'e0650b109ec8f78ccc370fa27762b0c485cee4f208156a671f346e8544fc2214');
const [css, view, logic] = await Promise.all(['02-helmet.html', '03-view.html', '05-logic.js'].map(name => readFile(path.join(root, 'src/app/fragments', name), 'utf8')));
let html = baseline;
const edits = [];
function replace(label, before, after) {
  const offset = html.indexOf(before);
  assert.ok(offset >= 0, `Missing ${label} anchor`);
  assert.equal(html.indexOf(before, offset + before.length), -1, `Ambiguous ${label} anchor`);
  html = html.slice(0, offset) + after + html.slice(offset + before.length);
  edits.push({ label, offset, before, after });
}
function slice(source, start, end) {
  const offset = source.indexOf(start);
  assert.ok(offset >= 0 && source.indexOf(end, offset + start.length) >= 0);
  return source.slice(offset, source.indexOf(end, offset + start.length));
}
const styles = slice(css, '  .registry-intro {', '  @keyframes dcSlideIn');
replace('onboarding styles', '  @keyframes dcSlideIn', styles + '  @keyframes dcSlideIn');
replace('display name plus', '>Реестр документов</span>', '>Реестр документов+</span>');
const intro = slice(view, '  <section class="registry-intro"', '  <!-- ░░ CONTENT ░░ -->');
const entries = '  <div class="registry-help-toolbar" style="display:flex;justify-content:flex-end;gap:8px;background:#18181b;padding:7px 16px;flex:none;">\n' +
  '    <button type="button" onclick="{{ openOnboarding }}" class="registry-help-entry" data-registry-help-entry aria-expanded="{{ onboardingOpen }}" aria-controls="registry-start-block">Помощь <sc-if value="{{ helpHasUpdate }}" hint-placeholder-val="false"><span data-registry-help-update>Новое</span></sc-if></button>\n  </div>\n';
replace('always available entries and intro', '  <!-- ░░ CONTENT ░░ -->', entries + intro + '  <!-- ░░ CONTENT ░░ -->');
replace('sections target', '<nav style="display: flex; flex-direction: column;', '<nav data-registry-guide="sections" style="display: flex; flex-direction: column;');
replace('search target', '<input value="{{ search }}" oninput="{{ setSearch }}"', '<input data-registry-guide="search" aria-label="Поиск документов" value="{{ search }}" oninput="{{ setSearch }}"');
replace('filter target', '<button type="button" onclick="{{ toggleFilter }}"', '<button type="button" data-registry-guide="filter" onclick="{{ toggleFilter }}"');
replace('create target without altering permission guard', '<button type="button" onclick="{{ openWizard }}" style="background: #4f46e5; color: #fff; border: none; border-radius: 8px; padding: 8px 15px;', '<button type="button" data-registry-guide="create" onclick="{{ openWizard }}" style="background: #4f46e5; color: #fff; border: none; border-radius: 8px; padding: 8px 15px;');

// Move the existing training modal outside access guards, preserving its real
// training buttons and callbacks rather than the older source's static cards.
const helpMarker = '  <!-- ░░ HELP / TRAINING MODAL ░░ -->';
const oldHelp = slice(html, helpMarker, '  </sc-if>\n  </sc-if>\n  </sc-if>') + '  </sc-if>\n';
const oldTraining = slice(oldHelp, '        <div style="display: flex; flex-direction: column; gap: 8px;">', '          </sc-for>\n        </div>') + '          </sc-for>\n        </div>';
let newPanels = slice(view, '  <sc-if value="{{ guideOpen }}"', '\n</div>\n</x-dc>');
const newTraining = slice(newPanels, '        <div style="display: flex; flex-direction: column; gap: 8px;">', '          </sc-for>\n        </div>') + '          </sc-for>\n        </div>';
newPanels = newPanels.replace(newTraining, oldTraining);
replace('remove guarded help modal', oldHelp, '');
replace('append help outside guards', '</div>\n</x-dc>', newPanels + '\n</div>\n</x-dc>');
replace('mount keyboard listener', '  componentDidMount() {', '  componentDidMount() {\n    this.helpKeyboardHandler = event => this.handleHelpKeyboard(event);\n    window.addEventListener(\'keydown\', this.helpKeyboardHandler);');
replace('unmount keyboard listener', '  componentWillUnmount() {', '  componentWillUnmount() {\n    window.removeEventListener(\'keydown\', this.helpKeyboardHandler);\n    this.clearGuideTarget();');
const helpVersion = `release_${sha(baseline + css + view + logic).slice(0, 16)}`;
const methods = slice(logic, "  HELP_VERSION = '20261005';", '  async initializeRegistry()').replace("HELP_VERSION = '20261005'", `HELP_VERSION = '${helpVersion}'`);
replace('guide methods', '  reportContentSize() {', methods + '  reportContentSize() {');
replace('policy-only document visit header', "      headers: {\n        accept: 'application/json',", "      headers: {\n        accept: 'application/json',\n        ...this.helpVisitHeaders(path),");
replace('guide state', '    helpOpen: false,', '    helpOpen: false,\n    onboardingOpen: false,\n    helpHasUpdate: false,\n    guideOpen: false,\n    guideIndex: 0,');
replace('verified policy preference initialization', "      this.serverPolicy = await this.api('/api/v1/registry/me/policy');\n      this.policyLoadError = null;", "      this.serverPolicy = await this.api('/api/v1/registry/me/policy');\n      this.policyLoadError = null;\n      this.initializeHelpPreferences(this.serverPolicy);");
const bindings = slice(logic, '      onboardingOpen: S.onboardingOpen,', '      typeModalOpen: S.typeModalOpen,');
replace('help and guide callbacks', '      openHelp: () => this.setState({ helpOpen: true }),\n      closeHelp: () => this.setState({ helpOpen: false }),\n', bindings);

// An exact inverse proves all other markup, business logic and guards survived.
let restored = html;
for (const edit of [...edits].reverse()) {
  assert.equal(restored.slice(edit.offset, edit.offset + edit.after.length), edit.after);
  restored = restored.slice(0, edit.offset) + edit.before + restored.slice(edit.offset + edit.after.length);
}
assert.equal(restored, baseline, 'Overlay altered unrelated production code.');
for (const output of ['app', 'frontend/public/legacy']) {
  await mkdir(path.join(root, output), { recursive: true });
  await writeFile(path.join(root, output, 'index.html'), html);
  await writeFile(path.join(root, output, '8806a829-aaac-4231-912d-276bb4fddfa4.js'), runtime);
}
const report = { baselineSha256: sha(baseline), outputSha256: sha(html), baselineBytes: Buffer.byteLength(baseline), outputBytes: Buffer.byteLength(html), runtimeSha256: sha(runtime), helpVersion, inverseByteForByte: true, productionRuntimePreserved: true, edits: edits.map(({ label, before, after }) => ({ label, removedBytes: Buffer.byteLength(before), addedBytes: Buffer.byteLength(after) })) };
await mkdir(path.join(root, 'docs/evidence/onboarding-20261005'), { recursive: true });
await writeFile(path.join(root, 'docs/evidence/onboarding-20261005/production-overlay.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
