/* Offline rc.5 Minis file patcher. Bootstraps with the application's bundled Node. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import cp from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PACKAGE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = 'open-dsh/windows-minis-rc5-patch/v1';
const STATE = '.minis-rc5-patch';
const GATE = 'bundled-plugins/desktop-preset-attempt.v1.json';
const SEED = 'bundled-plugins/minis-turn-recovery.seeded.json';
function fail(message) { throw new Error(message); }
function hashFile(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try { let size; while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function exists(file) { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function regular(file) { const s = fs.lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) fail(`不是普通文件：${file}`); return s; }
function safe(root, relative) {
  if (typeof relative !== 'string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(p => !p || p === '.' || p === '..')) fail('补丁包含无效的相对路径。');
  const target = path.resolve(root, ...relative.split('/'));
  if (!target.startsWith(root + path.sep)) fail('补丁路径超出所选目录。');
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) fail(`路径含目录联接或符号链接：${current}`);
  }
  return target;
}
function readJson(file, limit = 1024 * 1024) {
  if (regular(file).size > limit) fail(`JSON 文件超过读取上限：${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
}
function saveJson(file, data) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}
function copyVerified(source, dest, expected) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  if (hashFile(dest) !== expected) fail(`备份校验失败：${source}`);
}
function optionalHash(file) { return exists(file) ? (regular(file), hashFile(file)) : null; }
function manifest() {
  const m = readJson(path.join(PACKAGE, 'manifest.json'));
  if (m.schema !== MANIFEST || m.version !== '0.2.2-rc.5' || m.arch !== 'x64' || m.files.length !== 9) fail('补丁清单版本不匹配。');
  const seen = new Set();
  for (const entry of m.files) {
    if (seen.has(entry.path)) fail('补丁清单包含重复文件。');
    seen.add(entry.path);
    safe(PACKAGE, entry.payload);
    if (!/^[a-f0-9]{64}$/u.test(entry.targetSha256) || !/^[a-f0-9]{64}$/u.test(entry.payloadSha256)
      || (entry.baseSha256 !== null && !/^[a-f0-9]{64}$/u.test(entry.baseSha256))) fail('补丁清单哈希格式错误。');
    if (!Number.isSafeInteger(entry.targetSize) || entry.targetSize < 0 || entry.targetSize > 512 * 1024 * 1024) fail('补丁目标文件大小错误。');
  }
  return m;
}
function resolveHome(explicit) {
  if (explicit) return fs.realpathSync(path.resolve(explicit));
  const configured = process.env.DSH_HOME?.trim();
  if (configured) return fs.realpathSync(configured === '~' ? os.homedir() : path.resolve(configured.replace(/^~[/\\]/u, os.homedir() + path.sep)));
  if (!process.env.APPDATA) fail('APPDATA 未设置；请用第三个参数明确指定当前 DSH_HOME。');
  const desktop = path.join(process.env.APPDATA, 'open-deepseek-harness-desktop');
  const setupPath = path.join(desktop, 'data-home-setup.json');
  if (exists(setupPath)) {
    const setup = readJson(setupPath, 65536);
    if (setup.schema !== 'open-deepseek-harness-desktop/data-home-setup/v1' || typeof setup.dshHome !== 'string' || !path.isAbsolute(setup.dshHome)) fail('数据目录记录格式异常；请明确指定 DSH_HOME。');
    if (setup.mode === 'copied' && setup.portablePluginRestore !== '1') fail('当前是保留旧版复制 Profile 的模式；请先在桌面设置中完成 Profile 迁移，再应用补丁。');
    return fs.realpathSync(setup.dshHome);
  }
  return fs.realpathSync(path.join(desktop, 'dsh-home'));
}
function validateRoot(root) {
  regular(safe(root, 'Open DeepSeek Harness Desktop.exe'));
  regular(safe(root, 'resources/app.asar'));
  const pkg = readJson(safe(root, 'resources/harness/package.json'));
  if (pkg.version !== '0.2.2-rc.5') fail(`仅适用于 v0.2.2-rc.5，当前运行时为 ${pkg.version}。`);
}
function ensureStopped(root, home) {
  for (const lock of ['profiles/node_modules.lock', 'profiles/web/node_modules.lock', 'plugin-snapshots/v1/.profile-plugin-mutation.web.lock']) {
    if (exists(safe(home, lock))) fail(`Profile 锁仍存在，请先退出桌面和相关 dsh 进程：${lock}`);
  }
  if (process.platform !== 'win32') return;
  const command = '$ErrorActionPreference="Stop"; $r=$env:DSH_PATCH_INSTALL_ROOT.TrimEnd("\\")+"\\"; $h=$env:DSH_PATCH_PROFILE_ROOT; $id=[int]$env:DSH_PATCH_NODE_PID; $found=@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $id -and (($_.ExecutablePath -and $_.ExecutablePath.StartsWith($r,[StringComparison]::OrdinalIgnoreCase)) -or $_.Name -eq "Open DeepSeek Harness Desktop.exe" -or ($_.Name -match "^(node|dsh)(\\.exe)?$" -and $_.CommandLine -and $_.CommandLine.IndexOf($h,[StringComparison]::OrdinalIgnoreCase) -ge 0)) }); if($found.Count -gt 0){ Write-Output ($found.ProcessId -join ","); exit 3 }';
  const result = cp.spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, DSH_PATCH_INSTALL_ROOT: root, DSH_PATCH_PROFILE_ROOT: home, DSH_PATCH_NODE_PID: String(process.pid) }, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  if (result.error || result.status !== 0) fail(`请先完全退出桌面和相关 dsh/Node 进程，再重试。${result.status === 3 ? '仍运行的 PID：' + result.stdout.trim() : '进程状态检查未通过。'}`);
}
function auditStartup(root, home) {
  const bundled = readJson(safe(root, 'resources/bundled-plugins/manifest.json'));
  const profilePath = safe(home, 'profiles/web/package.json');
  const profile = readJson(profilePath);
  const dependencies = { ...profile.devDependencies, ...profile.dependencies };
  const tracked = [{ path: profilePath, sha256: hashFile(profilePath) }];
  for (const entry of bundled.plugins.filter(e => e.installPolicy === 'startup' && e.packageName !== '@local/minis-turn-recovery')) {
    const markerPath = safe(home, `bundled-plugins/${entry.seedId}.seeded.json`);
    if (!exists(markerPath)) fail(`原版预装插件尚未完成准备，请先启动原版并完成修复：${entry.packageName}`);
    const marker = readJson(markerPath);
    tracked.push({ path: markerPath, sha256: hashFile(markerPath) });
    const dependency = Object.entries(dependencies).find(([name, spec]) => name === entry.packageName || (typeof spec === 'string' && spec.startsWith(`npm:${entry.packageName}@`)));
    if (marker.schema !== 4 || marker.handledBundledVersion !== entry.version) fail(`原版插件标记需要先修复：${entry.packageName}`);
    if (marker.state === 'removed' && dependency === undefined) continue;
    if (marker.state !== 'installed' || dependency === undefined || !profile.dsh?.profile?.bundles?.includes(dependency[0])) fail(`原版插件状态未稳定，已停止：${entry.packageName}`);
    const installedPath = path.join(home, 'profiles', entry.profile, 'node_modules', ...dependency[0].split('/'), 'package.json');
    const installed = readJson(installedPath);
    if (installed.name !== entry.packageName || installed.version !== marker.installedVersion || typeof installed.version !== 'string') fail(`原版插件实际版本与标记不同：${entry.packageName}`);
    tracked.push({ path: installedPath, sha256: hashFile(installedPath) });
    if (entry.approvedBuilds?.length) {
      const workspacePath = path.join(home, 'profiles', entry.profile, 'pnpm-workspace.yaml');
      const yaml = require(path.join(root, 'resources/harness/node_modules/yaml'));
      const document = yaml.parseDocument(fs.readFileSync(workspacePath, 'utf8'));
      if (document.errors.length || !entry.approvedBuilds.every(name => typeof document.getIn(['allowBuilds', name]) === 'boolean')) fail(`插件构建许可尚未明确，请先在原版处理：${entry.packageName}`);
      tracked.push({ path: workspacePath, sha256: hashFile(workspacePath) });
    }
  }
  return tracked;
}
function decode(entry, base, destination) {
  const source = safe(PACKAGE, entry.payload);
  if (hashFile(source) !== entry.payloadSha256) fail(`补丁载荷损坏：${entry.payload}`);
  const data = zlib.gunzipSync(fs.readFileSync(source), { maxOutputLength: 128 * 1024 * 1024 });
  if (data.subarray(0, 8).toString('ascii') !== 'DSHDP001') fail('差分文件头无效。');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const output = fs.openSync(destination, 'wx');
  const input = base === null ? null : fs.openSync(base, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let p = 8, written = 0, ended = false;
  function need(n) { if (p + n > data.length) fail('差分文件被截断。'); }
  function write(bytes) { if (written + bytes.length > entry.targetSize) fail('差分输出超出清单大小。'); let at = 0; while (at < bytes.length) at += fs.writeSync(output, bytes, at, bytes.length - at); written += bytes.length; }
  try {
    while (p < data.length) {
      const op = data[p++];
      if (op === 255) { ended = true; break; }
      if (op === 0) {
        need(16); const start = Number(data.readBigUInt64LE(p)), length = Number(data.readBigUInt64LE(p + 8)); p += 16;
        if (input === null || !Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length <= 0 || start + length > entry.baseSize || written + length > entry.targetSize) fail('差分复制范围错误。');
        let done = 0;
        while (done < length) { const want = Math.min(buffer.length, length - done); const got = fs.readSync(input, buffer, 0, want, start + done); if (got !== want) fail('原文件读取不完整。'); write(buffer.subarray(0, got)); done += got; }
      } else if (op === 1) {
        need(4); const size = data.readUInt32LE(p); p += 4; need(size); write(data.subarray(p, p + size)); p += size;
      } else fail('差分包含未知操作。');
    }
    if (!ended || p !== data.length || written !== entry.targetSize) fail('差分输出长度或结束标记错误。');
    fs.fsyncSync(output);
  } finally { fs.closeSync(output); if (input !== null) fs.closeSync(input); }
  if (hashFile(destination) !== entry.targetSha256) fail(`重建结果校验失败：${entry.path}`);
}
function checkAnchors(root, m) {
  for (const entry of m.anchors) {
    const file = safe(root, entry.path);
    if (regular(file).size !== entry.size || hashFile(file) !== entry.sha256) fail(`安装目录不匹配官方 rc.5，已停止：${entry.path}`);
  }
}
function restore(root, home, backup, receipt, automatic = false) {
  if (receipt.home !== home || receipt.install !== root) fail('备份对应的数据目录或安装目录不同。');
  // A normal application launch may have committed a new Profile transaction.
  // Never replace its metadata or configuration with an older snapshot.
  const preserveProfile = optionalHash(safe(home, GATE)) !== null || optionalHash(safe(home, SEED)) !== receipt.seedBefore;
  if (!automatic && preserveProfile) {
    const profile = readJson(safe(home, 'profiles/web/package.json'));
    const dependencies = { ...profile.devDependencies, ...profile.dependencies };
    const recovery = Object.entries(dependencies).some(([name, spec]) => name === '@local/minis-turn-recovery' || (typeof spec === 'string' && spec.startsWith('npm:@local/minis-turn-recovery@')));
    if (recovery || profile.dsh?.profile?.bundles?.includes('@local/minis-turn-recovery')) fail('Profile 已在补丁后启动。请先通过桌面插件管理卸载 Minis 恢复插件，再退出桌面并回滚；本工具保留启动后的其他 Profile 更改。');
  }
  for (const entry of receipt.files) {
    if (entry.baseSha256 !== null) {
      const original = safe(path.join(backup, 'original'), entry.path);
      if (hashFile(original) !== entry.baseSha256) fail(`原始备份损坏：${entry.path}`);
    }
    const current = optionalHash(safe(root, entry.path));
    if (current !== entry.targetSha256 && current !== entry.baseSha256) fail(`回滚前发现文件已被其他程序修改：${entry.path}`);
  }
  receipt.status = 'rolling-back'; saveJson(path.join(backup, 'receipt.json'), receipt);
  for (const entry of [...receipt.files].reverse()) {
    const target = safe(root, entry.path);
    if (optionalHash(target) === entry.baseSha256) continue;
    if (entry.baseSha256 === null) fs.unlinkSync(target);
    else {
      const staged = safe(path.join(backup, 'restore'), entry.path);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.copyFileSync(safe(path.join(backup, 'original'), entry.path), staged);
      fs.renameSync(staged, target);
    }
  }
  const gate = safe(home, GATE);
  const currentGate = optionalHash(gate);
  const profileChanged = optionalHash(safe(home, SEED)) !== receipt.seedBefore || (currentGate !== null && currentGate !== receipt.gateBefore);
  if (!profileChanged && receipt.gateBefore !== null && currentGate === null) {
    const original = path.join(backup, 'profile-gate.json');
    if (hashFile(original) !== receipt.gateBefore) fail('Profile 准备标记的备份损坏。');
    const temp = gate + '.minis-rollback.tmp'; fs.copyFileSync(original, temp, fs.constants.COPYFILE_EXCL); fs.renameSync(temp, gate);
  }
  for (const entry of receipt.files) if (optionalHash(safe(root, entry.path)) !== entry.baseSha256) fail(`回滚后校验失败：${entry.path}`);
  receipt.profileChangesPreserved = profileChanged;
  receipt.status = profileChanged && automatic ? 'rolled-back-profile-preserved' : 'rolled-back'; saveJson(path.join(backup, 'receipt.json'), receipt);
  if (profileChanged && automatic) fail('程序原文件已恢复；同时检测到外部 Profile 变化，已保留这些变化，请检查 Profile 后继续。');
}
function run(action, install, homeArgument, options = {}) {
  if (!['apply', 'rollback', 'verify'].includes(action)) fail('用法：patch.mjs apply|rollback|verify 安装目录 [DSH_HOME]');
  if (!options.allowTestPlatform && (process.platform !== 'win32' || process.arch !== 'x64')) fail('请在 Windows x64 上运行补丁。');
  const root = fs.realpathSync(path.resolve(install));
  const home = resolveHome(homeArgument);
  validateRoot(root); regular(safe(home, 'profiles/web/package.json'));
  const m = manifest();
  const state = safe(root, STATE); fs.mkdirSync(state, { recursive: true });
  const receiptPath = path.join(state, 'current.json');
  if (action === 'verify') {
    checkAnchors(root, m);
    for (const entry of m.files) if (optionalHash(safe(root, entry.path)) !== entry.targetSha256) fail(`文件尚未应用或已变化：${entry.path}`);
    const seed = safe(home, SEED);
    const output = { filesVerified: true, profileRecoverySeeded: exists(seed), patchId: m.patchId, install: root, home };
    console.log(JSON.stringify(output, null, 2)); return output;
  }
  ensureStopped(root, home);
  const lock = path.join(state, 'operation.lock');
  let lockFd;
  try { lockFd = fs.openSync(lock, 'wx'); fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })); }
  catch (error) { if (error.code === 'EEXIST') fail('已有补丁事务或中断记录，请检查 .minis-rc5-patch/operation.lock 后恢复；不会并发修改。'); throw error; }
  try {
    if (action === 'rollback') {
      const current = readJson(receiptPath);
      const backup = safe(state, current.backup);
      const receipt = readJson(path.join(backup, 'receipt.json'));
      if (!['prepared', 'applying', 'applied', 'rolling-back', 'apply-failed'].includes(receipt.status)) fail(`当前记录无需回滚：${receipt.status}`);
      restore(root, home, backup, receipt);
      console.log(receipt.profileChangesPreserved ? '程序文件已回滚，启动后的 Profile 更改已保留。' : '程序文件和补丁前的准备标记均已回滚。'); return receipt;
    }
    checkAnchors(root, m);
    const hashes = m.files.map(entry => optionalHash(safe(root, entry.path)));
    if (hashes.every((hash, i) => hash === m.files[i].targetSha256)) {
      if (!exists(receiptPath)) fail('目标文件已存在，但缺少本工具的完整备份记录；请检查安装来源。');
      const current = readJson(receiptPath);
      const previous = readJson(path.join(safe(state, current.backup), 'receipt.json'));
      if (previous.status !== 'applied' || previous.home !== home || previous.install !== root || previous.patchId !== m.patchId) fail('目标文件已存在，但补丁事务尚未完成或对应其他 Profile；请先按原目录回滚。');
      console.log('所有目标文件已通过校验，且存在已完成的补丁记录，无需重复应用。');
      return { alreadyApplied: true };
    }
    for (let i = 0; i < m.files.length; i++) if (hashes[i] !== m.files[i].baseSha256) fail(`原文件与支持的官方 rc.5 不一致，已停止：${m.files[i].path}`);
    if (exists(receiptPath)) {
      const current = readJson(receiptPath); const previous = readJson(path.join(safe(state, current.backup), 'receipt.json'));
      if (previous.status !== 'rolled-back') fail('存在尚未结束的补丁事务，请先回滚。');
    }
    const audit = auditStartup(root, home);
    const backupId = 'backup-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const backup = path.join(state, backupId); fs.mkdirSync(backup);
    const receipt = { schema: MANIFEST, patchId: m.patchId, install: root, home, status: 'preparing', created: new Date().toISOString(), files: m.files, gateBefore: optionalHash(safe(home, GATE)), seedBefore: optionalHash(safe(home, SEED)) };
    if (receipt.gateBefore !== null) copyVerified(safe(home, GATE), path.join(backup, 'profile-gate.json'), receipt.gateBefore);
    for (const entry of m.files) {
      const source = safe(root, entry.path);
      if (entry.baseSha256 !== null) copyVerified(source, safe(path.join(backup, 'original'), entry.path), entry.baseSha256);
      decode(entry, entry.baseSha256 === null ? null : source, safe(path.join(backup, 'staged'), entry.path));
    }
    receipt.status = 'prepared'; saveJson(path.join(backup, 'receipt.json'), receipt); saveJson(receiptPath, { backup: backupId });
    try {
      receipt.status = 'applying'; saveJson(path.join(backup, 'receipt.json'), receipt);
      for (let i = 0; i < m.files.length; i++) {
        const entry = m.files[i]; const target = safe(root, entry.path);
        if (optionalHash(target) !== entry.baseSha256) fail(`应用时原文件发生变化：${entry.path}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(safe(path.join(backup, 'staged'), entry.path), target);
        if (options.failAfterFile === i + 1) fail('test: injected replacement failure');
      }
      if (optionalHash(safe(home, GATE)) !== receipt.gateBefore || optionalHash(safe(home, SEED)) !== receipt.seedBefore || audit.some(item => hashFile(item.path) !== item.sha256)) fail('Profile 在补丁过程中发生变化。');
      if (receipt.gateBefore !== null) fs.unlinkSync(safe(home, GATE));
      for (const entry of m.files) if (hashFile(safe(root, entry.path)) !== entry.targetSha256) fail(`最终文件校验失败：${entry.path}`);
      receipt.status = 'applied'; saveJson(path.join(backup, 'receipt.json'), receipt);
    } catch (error) {
      receipt.status = 'apply-failed'; saveJson(path.join(backup, 'receipt.json'), receipt);
      try { restore(root, home, backup, receipt, true); }
      catch (recovery) { throw new Error(`补丁已停止，自动回滚需继续处理。备份：${backup}；原错误：${error.message}；回滚：${recovery.message}`); }
      throw new Error(`补丁已停止，原文件已自动恢复：${error.message}`);
    }
    console.log('补丁文件已安装并通过 SHA-256 校验。下一次启动由桌面的原生 Profile 事务安装/启用 Minis 恢复插件。');
    console.log('备份目录：' + backup); return receipt;
  } finally { if (lockFd !== undefined) { fs.closeSync(lockFd); fs.unlinkSync(lock); } }
}
export { run, hashFile, decode, safe, manifest };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(process.argv[2], process.argv[3], process.argv[4] || undefined); }
  catch (error) { console.error('补丁已停止：' + error.message); process.exitCode = 1; }
}
