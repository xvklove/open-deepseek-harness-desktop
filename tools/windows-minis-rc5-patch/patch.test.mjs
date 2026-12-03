import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
function delta(data) {
  const size = Buffer.alloc(4); size.writeUInt32LE(data.length);
  return zlib.gzipSync(Buffer.concat([Buffer.from('DSHDP001'), Buffer.from([1]), size, data, Buffer.from([255])]));
}
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Minis 补丁 fixture '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, '程序 安装'); const home = path.join(root, '用户 数据'); const pkg = path.join(root, '补丁 包');
  fs.mkdirSync(pkg, { recursive: true });
  fs.copyFileSync(new URL('./patch.mjs', import.meta.url), path.join(pkg, 'patch.mjs'));
  const files = [];
  const names = ['Open DeepSeek Harness Desktop.exe', 'resources/app.asar', 'resources/bundled-plugins/manifest.json', ...Array.from({ length: 6 }, (_, i) => `resources/file-${i}.bin`)];
  for (const [i, name] of names.entries()) {
    const before = i === 8 ? null : Buffer.from(i === 2 ? JSON.stringify({ schema: 2, plugins: [] }) : 'original-' + name);
    const after = Buffer.from(i === 2 ? JSON.stringify({ schema: 2, plugins: [{ packageName: '@local/minis-turn-recovery', installPolicy: 'startup' }] }) : 'patched-' + name);
    if (before) write(path.join(install, name), before);
    const payload = delta(after); write(path.join(pkg, 'payload', i + '.gz'), payload);
    files.push({ path: name, baseSha256: before && sha(before), baseSize: before?.length ?? 0, targetSha256: sha(after), targetSize: after.length, payload: `payload/${i}.gz`, payloadSha256: sha(payload) });
  }
  const anchor = Buffer.from(JSON.stringify({ version: '0.2.2-rc.5' }));
  write(path.join(install, 'resources/harness/package.json'), anchor);
  write(path.join(home, 'profiles/web/package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }));
  const gate = path.join(home, 'bundled-plugins/desktop-preset-attempt.v1.json');
  const gateText = JSON.stringify({ schema: 2, attemptedVersion: '0.2.2-rc.5', attemptCount: 0, completed: true });
  write(gate, gateText);
  const untouched = ['.credentials.yaml', 'settings.yaml', 'sessions/test.jsonl', 'profiles/web/user-setting.txt'];
  for (const p of untouched) write(path.join(home, p), 'sentinel:' + p);
  const m = { schema: 'open-dsh/windows-minis-rc5-patch/v1', patchId: 'minis-rc5-windows-x64-1', version: '0.2.2-rc.5', arch: 'x64', platform: 'win32', files, anchors: [{ path: 'resources/harness/package.json', size: anchor.length, sha256: sha(anchor) }] };
  write(path.join(pkg, 'manifest.json'), JSON.stringify(m));
  const api = await import(pathToFileURL(path.join(pkg, 'patch.mjs')).href);
  const run = (action, options = {}) => api.run(action, install, home, { allowTestPlatform: true, ...options });
  const assertBase = () => { for (const entry of files) assert.equal(fs.existsSync(path.join(install, entry.path)) ? sha(fs.readFileSync(path.join(install, entry.path))) : null, entry.baseSha256); };
  const assertPatched = () => { for (const entry of files) assert.equal(sha(fs.readFileSync(path.join(install, entry.path))), entry.targetSha256); };
  const assertUntouched = () => { for (const p of untouched) assert.equal(fs.readFileSync(path.join(home, p), 'utf8'), 'sentinel:' + p); };
  return { root, install, home, pkg, files, m, api, run, gate, gateText, assertBase, assertPatched, assertUntouched };
}

test('apply, verify, idempotence and rollback preserve credentials, sessions and settings', async t => {
  const f = await fixture(t);
  f.run('apply'); f.assertPatched(); f.assertUntouched(); assert.equal(fs.existsSync(f.gate), false);
  assert.equal(f.run('verify').filesVerified, true);
  assert.equal(f.run('apply').alreadyApplied, true);
  f.run('rollback'); f.assertBase(); f.assertUntouched(); assert.equal(fs.readFileSync(f.gate, 'utf8'), f.gateText);
});
test('every interrupted replacement rolls back the exact original files', async t => {
  for (let i = 1; i <= 9; i++) {
    const f = await fixture(t); assert.throws(() => f.run('apply', { failAfterFile: i }), /原文件已自动恢复/u);
    f.assertBase(); f.assertUntouched(); assert.equal(fs.readFileSync(f.gate, 'utf8'), f.gateText);
  }
});
test('rollback resumes a transaction interrupted before its final status was persisted', async t => {
  for (const status of ['prepared', 'applying', 'rolling-back']) {
    const f = await fixture(t); f.run('apply');
    const state = path.join(f.install, '.minis-rc5-patch');
    const { backup } = JSON.parse(fs.readFileSync(path.join(state, 'current.json')));
    const receiptPath = path.join(state, backup, 'receipt.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath));
    receipt.status = status; write(receiptPath, JSON.stringify(receipt));
    assert.throws(() => f.run('apply'), /事务尚未完成/u);
    f.run('rollback'); f.assertBase(); f.assertUntouched();
    assert.equal(fs.readFileSync(f.gate, 'utf8'), f.gateText);
  }
});
test('a modified baseline stops before replacing any other file', async t => {
  const f = await fixture(t); const altered = path.join(f.install, f.files[1].path); fs.appendFileSync(altered, 'user edit');
  assert.throws(() => f.run('apply'), /原文件与支持的官方/u);
  assert.equal(sha(fs.readFileSync(path.join(f.install, f.files[0].path))), f.files[0].baseSha256); f.assertUntouched();
});
test('a damaged payload leaves every original intact', async t => {
  const f = await fixture(t); fs.appendFileSync(path.join(f.pkg, f.files[0].payload), 'damage');
  assert.throws(() => f.run('apply'), /载荷损坏/u); f.assertBase(); f.assertUntouched();
});
test('an occupied Profile lock stops before file replacement', async t => {
  for (const lock of ['profiles/node_modules.lock', 'profiles/web/node_modules.lock', 'plugin-snapshots/v1/.profile-plugin-mutation.web.lock']) {
    const f = await fixture(t); write(path.join(f.home, lock), 'lock');
    assert.throws(() => f.run('apply'), /Profile 锁仍存在/u); f.assertBase();
  }
});
test('rollback preserves a Profile that has started after patching', async t => {
  const f = await fixture(t); f.run('apply'); write(f.gate, '{"completed":true}');
  write(path.join(f.home, 'bundled-plugins/minis-turn-recovery.seeded.json'), '{"schema":4}');
  const profilePath = path.join(f.home, 'profiles/web/package.json');
  write(profilePath, JSON.stringify({ dependencies: { '@local/minis-turn-recovery': '1.0.2' }, dsh: { profile: { bundles: ['@local/minis-turn-recovery'] } } }));
  assert.throws(() => f.run('rollback'), /Profile 已在补丁后启动/u); f.assertPatched(); f.assertUntouched();
  write(profilePath, JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } }, keepUserChange: true }));
  f.run('rollback'); f.assertBase();
  assert.equal(JSON.parse(fs.readFileSync(profilePath)).keepUserChange, true);
  assert.equal(fs.readFileSync(f.gate, 'utf8'), '{"completed":true}');
});
test('missing original startup markers stop unrelated reconciliation', async t => {
  const f = await fixture(t);
  const before = Buffer.from(JSON.stringify({ schema: 2, plugins: [{ seedId: 'keep', packageName: 'keep', version: '1.0.0', installPolicy: 'startup', profile: 'web' }] }));
  write(path.join(f.install, 'resources/bundled-plugins/manifest.json'), before);
  f.m.files[2].baseSha256 = sha(before); f.m.files[2].baseSize = before.length;
  write(path.join(f.pkg, 'manifest.json'), JSON.stringify(f.m));
  assert.throws(() => f.run('apply'), /原版预装插件尚未完成准备/u);
  assert.equal(sha(fs.readFileSync(path.join(f.install, f.files[0].path))), f.files[0].baseSha256);
});
test('scope rejects path traversal and symbolic links', async t => {
  const f = await fixture(t); assert.throws(() => f.api.safe(f.install, '../outside'), /无效的相对路径/u);
  if (process.platform !== 'win32') {
    fs.symlinkSync(f.home, path.join(f.install, 'linked'));
    assert.throws(() => f.api.safe(f.install, 'linked/settings.yaml'), /符号链接/u);
  }
});
test('decoder copies bounded source ranges and rejects a truncated patch', async t => {
  const f = await fixture(t); const original = Buffer.from('abcdef'); const base = path.join(f.root, 'base'); write(base, original);
  const op = Buffer.alloc(17); op[0] = 0; op.writeBigUInt64LE(1n, 1); op.writeBigUInt64LE(3n, 9);
  const raw = Buffer.concat([Buffer.from('DSHDP001'), op, Buffer.from([255])]);
  const compressed = zlib.gzipSync(raw); write(path.join(f.pkg, 'payload/copy.gz'), compressed);
  const entry = { payload: 'payload/copy.gz', payloadSha256: sha(compressed), baseSize: 6, targetSize: 3, targetSha256: sha(Buffer.from('bcd')), path: 'copy' };
  f.api.decode(entry, base, path.join(f.root, 'copied')); assert.equal(fs.readFileSync(path.join(f.root, 'copied'), 'utf8'), 'bcd');
  const broken = zlib.gzipSync(raw.subarray(0, 15)); write(path.join(f.pkg, 'payload/copy.gz'), broken); entry.payloadSha256 = sha(broken);
  assert.throws(() => f.api.decode(entry, base, path.join(f.root, 'broken')), /截断/u);
});
