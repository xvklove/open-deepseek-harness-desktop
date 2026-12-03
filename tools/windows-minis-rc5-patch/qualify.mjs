/** Native Windows artifact checks; all test state lives in caller-owned temporary directories. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runElectronPackageProbe } from '../../apps/desktop/scripts/electron-package-probe.mjs';

const [installArgument, homeArgument, packageArgument, evidenceArgument] = process.argv.slice(2);
if (!installArgument || !homeArgument || !packageArgument || !evidenceArgument) throw new Error('usage: qualify.mjs extracted-original-app disposable-home patch-package evidence.json');
const install = path.resolve(installArgument), home = path.resolve(homeArgument), pkg = path.resolve(packageArgument);
if (fs.existsSync(home)) throw new Error('Qualification home must not already exist.');
const { run, hashFile } = await import(pathToFileURL(path.join(pkg, 'patch.mjs')).href);
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json')));
const originalPlugins = JSON.parse(fs.readFileSync(path.join(install, 'resources/bundled-plugins/manifest.json'))).plugins;
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
const dependencies = {}, bundles = [], builds = {};
for (const entry of originalPlugins.filter(e => e.installPolicy === 'startup')) {
  dependencies[entry.packageName] = entry.version; bundles.push(entry.packageName);
  write(path.join(home, 'profiles/web/node_modules', ...entry.packageName.split('/'), 'package.json'), JSON.stringify({ name: entry.packageName, version: entry.version }));
  write(path.join(home, 'bundled-plugins', entry.seedId + '.seeded.json'), JSON.stringify({ schema: 4, handledBundledVersion: entry.version, installedVersion: entry.version, state: 'installed', ownership: 'user' }));
  for (const name of entry.approvedBuilds ?? []) builds[name] = false;
}
write(path.join(home, 'profiles/web/package.json'), JSON.stringify({ dependencies, dsh: { profile: { bundles } } }));
write(path.join(home, 'profiles/web/pnpm-workspace.yaml'), 'allowBuilds:\n' + Object.entries(builds).map(([name, value]) => `  ${JSON.stringify(name)}: ${value}\n`).join(''));
const gate = path.join(home, 'bundled-plugins/desktop-preset-attempt.v1.json');
const originalGate = JSON.stringify({ schema: 2, attemptedVersion: '0.2.2-rc.5', attemptCount: 0, completed: true }); write(gate, originalGate);
const untouched = ['.credentials.yaml', 'settings.yaml', 'sessions/do-not-touch.jsonl'];
for (const file of untouched) write(path.join(home, file), 'qualification sentinel ' + file);
const snapshots = new Map(untouched.map(file => [file, hashFile(path.join(home, file))]));
const evidence = { schema: 'open-dsh/windows-minis-rc5-patch-qualification/v1', platform: process.platform, arch: process.arch, patchId: manifest.patchId, patchEngineSha256: hashFile(path.join(pkg, 'patch.mjs')), manifestSha256: hashFile(path.join(pkg, 'manifest.json')), checks: [], nativeProbes: [], recoveryTests: null };
const options = { allowTestPlatform: process.platform !== 'win32' };
run('apply', install, home, options); evidence.checks.push('real-baseline-nine-files-reconstructed');
assert.equal(run('verify', install, home, options).filesVerified, true);
const patchedPlugins = JSON.parse(fs.readFileSync(path.join(install, 'resources/bundled-plugins/manifest.json'))).plugins;
assert.deepEqual(patchedPlugins.filter(p => p.packageName !== '@local/minis-turn-recovery'), originalPlugins);
evidence.checks.push('original-plugin-versions-preserved');
assert.equal(fs.existsSync(gate), false); evidence.checks.push('same-version-gate-backed-up-and-cleared');
if (process.platform === 'win32') {
  const executable = path.join(install, 'Open DeepSeek Harness Desktop.exe');
  for (const [argument, marker] of [['--dsh-native-smoke', 'DSH_NATIVE_SMOKE_READY'], ['--dsh-main-import-smoke', 'DSH_MAIN_IMPORT_SMOKE_READY']]) {
    const result = await runElectronPackageProbe({ executable, args: [argument], marker, timeoutMs: 45000 });
    evidence.nativeProbes.push({ argument, markerSeen: result.markerSeen, exitCode: result.exitCode, timedOut: result.timedOut, closed: result.closed });
  }
  const node = path.join(install, 'resources/runtime/win32-x64/node.exe');
  const recovery = spawnSync(node, ['--test', 'apps/desktop/plugins/minis-turn-recovery/test.mjs', 'apps/desktop/plugins/minis-turn-recovery/runtime.test.mjs'], {
    encoding: 'utf8', timeout: 120000, env: { ...process.env, DSH_INSTALL_DIR: path.join(install, 'resources/harness'), DSH_NODE_EXECUTABLE: node }, maxBuffer: 4 * 1024 * 1024,
  });
  console.log(recovery.stdout); if (recovery.stderr) console.error(recovery.stderr);
  if (recovery.error || recovery.status !== 0) throw new Error('Patched-runtime recovery tests failed: ' + (recovery.error?.message ?? recovery.status));
  evidence.recoveryTests = { exitCode: recovery.status, stdout: recovery.stdout };
}
run('rollback', install, home, options);
for (const entry of manifest.files) assert.equal(fs.existsSync(path.join(install, entry.path)) ? hashFile(path.join(install, entry.path)) : null, entry.baseSha256);
assert.equal(fs.readFileSync(gate, 'utf8'), originalGate); evidence.checks.push('exact-baseline-and-gate-rollback');
for (const [file, before] of snapshots) assert.equal(hashFile(path.join(home, file)), before);
evidence.checks.push('credentials-settings-and-sessions-unchanged');
assert.throws(() => run('apply', install, home, { ...options, failAfterFile: 4 }), /原文件已自动恢复/u);
for (const entry of manifest.files) assert.equal(fs.existsSync(path.join(install, entry.path)) ? hashFile(path.join(install, entry.path)) : null, entry.baseSha256);
evidence.checks.push('real-files-mid-apply-failure-restored');
evidence.passed = true; write(path.resolve(evidenceArgument), JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence, null, 2));
