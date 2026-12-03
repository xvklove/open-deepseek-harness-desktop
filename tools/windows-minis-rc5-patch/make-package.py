"""Build a bounded, offline patch from the two hash-pinned Windows distributions."""
from pathlib import Path
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[2]
DEFAULT = ROOT / '.artifacts/windows-minis-patch'
parser = argparse.ArgumentParser()
parser.add_argument('--base', type=Path, default=DEFAULT / 'baseline/DeepSeek-Harness-windows-x64.zip')
parser.add_argument('--target', type=Path, default=ROOT / '.artifacts/desktop-windows-ci/DeepSeek-Harness-windows-x64.zip')
parser.add_argument('--out', type=Path, default=DEFAULT / 'final/package')
parser.add_argument('--evidence', type=Path, nargs='+', default=[])
args = parser.parse_args()
subprocess.run([sys.executable, str(Path(__file__).with_name('build-payload.py')), str(args.base), str(args.target), str(args.out)], cwd=ROOT, check=True)
args.out.mkdir(parents=True, exist_ok=True)
shutil.copyfile(Path(__file__).with_name('patch.mjs'), args.out / 'patch.mjs')
launcher = r'''@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "PATCH_ACTION=apply"
if /I "%~n0"=="Rollback-Minis" set "PATCH_ACTION=rollback"
if /I "%~n0"=="Verify-Minis" set "PATCH_ACTION=verify"
set "PATCH_INSTALL=%~1"
set "PATCH_PROFILE=%~2"
if not defined PATCH_INSTALL if exist "%LOCALAPPDATA%\Programs\Open DeepSeek Harness Desktop\resources\runtime\win32-x64\node.exe" set "PATCH_INSTALL=%LOCALAPPDATA%\Programs\Open DeepSeek Harness Desktop"
if not defined PATCH_INSTALL if exist "%ProgramFiles%\Open DeepSeek Harness Desktop\resources\runtime\win32-x64\node.exe" set "PATCH_INSTALL=%ProgramFiles%\Open DeepSeek Harness Desktop"
if not defined PATCH_INSTALL set /p "PATCH_INSTALL=请输入原版 rc.5 程序安装目录（含主 EXE）："
set "PATCH_INSTALL=%PATCH_INSTALL:"=%"
echo 操作：%PATCH_ACTION%
echo 安装目录："%PATCH_INSTALL%"
if not exist "%PATCH_INSTALL%\resources\runtime\win32-x64\node.exe" goto missing
if defined PATCH_PROFILE goto explicit
"%PATCH_INSTALL%\resources\runtime\win32-x64\node.exe" "%~dp0patch.mjs" "%PATCH_ACTION%" "%PATCH_INSTALL%"
goto finish
:explicit
"%PATCH_INSTALL%\resources\runtime\win32-x64\node.exe" "%~dp0patch.mjs" "%PATCH_ACTION%" "%PATCH_INSTALL%" "%PATCH_PROFILE%"
goto finish
:missing
echo 未找到应用自带的 Node，请选择程序安装目录，而非数据目录。
set "PATCH_RESULT=1"
goto pause_end
:finish
set "PATCH_RESULT=%ERRORLEVEL%"
:pause_end
if not "%DSH_PATCH_NO_PAUSE%"=="1" pause
exit /b %PATCH_RESULT%
'''
for name in ['Apply-Minis.cmd', 'Rollback-Minis.cmd', 'Verify-Minis.cmd']:
    (args.out / name).write_bytes(launcher.replace('\n', '\r\n').encode('utf-8'))
readme = '''Windows x64 v0.2.2-rc.5 Minis 离线补丁 1

适用：flaqai 原版 odsh-v0.2.2-rc.5 Windows x64，已启动并完成初始化的本地 Profile。
安装版和原版 ZIP 解压版均按精确文件 SHA-256 识别。其他版本或已改装文件会停止。
这是原版安装目录的差分更新包；请保留原安装目录与用户数据目录。

内容
- Minis 请求和模型发现 UA：Minis/1.0。
- 每个 Agent 每轮最多 100 步，重试不另占已准入步骤。
- 恢复插件 1.0.2：80 个 assistant 消息触发持久压缩，特定上游会话限制在压缩确有进展后重试一次。
- REA catalog 默认 hot-cold，保留显式环境覆盖。REA 本体仍需单独安装。
- 原版其他预装插件版本保持原样。Minis API Key 沿用现有凭据或 MINIS_API_KEY。

使用
1. 完全退出桌面程序、托盘及关联的 dsh 任务，先保存当前工作。
2. 将此 ZIP 完整解压到单独文件夹。
3. 双击 Apply-Minis.cmd。它尝试常见安装目录；非默认目录可直接运行：
   Apply-Minis.cmd "D:\\Apps\\Open DeepSeek Harness Desktop"
4. 自定义数据目录通常从 data-home-setup.json 自动读取，也可明确指定：
   Apply-Minis.cmd "D:\\Apps\\Open DeepSeek Harness Desktop" "D:\\My DSH Home"
5. 提示文件更新完成后启动桌面。首次启动会通过桌面原有 Profile 事务安装/启用 Minis 恢复插件；普通传递依赖仍按原 Profile 的 pnpm 缓存/registry 规则处理，必要时需要联网。
6. 完成启动后退出桌面，运行 Verify-Minis.cmd 检查。filesVerified 表示程序文件匹配；profileRecoverySeeded 表示当前 Profile 已有恢复插件种子记录。文件更新成功不等于插件已经完成启动。

保护与备份
补丁逐一校验原文件、载荷、重建结果，只更新清单中的 9 个程序文件。
补丁会只读审计原版全部 startup 插件；若其状态未稳定，先启动原版完成修复再应用。
它不读取或输出 API Key，不覆盖 .credentials.yaml、settings.yaml 或会话文件。
它备份并移走一个同版本预装准备标记，让下一次启动由原生事务处理新增插件。
补丁本身可离线应用。安装在 Program Files 时可能需要以同一用户提升权限运行；不要换另一个账户操作默认 Profile。
备份保存在安装目录 .minis-rc5-patch 下。请保留此目录。
如遇操作锁残留，先核对其中记录的 PID 已退出，再移走 operation.lock，并运行回滚；不要并发运行补丁。

回滚
尚未重新启动桌面时：直接运行 Rollback-Minis.cmd（可传相同的安装目录、数据目录），恢复 9 个原文件及准备标记。
已启动并安装恢复插件时：先在桌面插件管理中卸载 @local/minis-turn-recovery，退出桌面后再运行 Rollback-Minis.cmd。工具恢复程序文件，保留启动后的其他 Profile 更改。
若补丁期间替换失败，会尝试自动恢复原文件；遇到外部修改或损坏备份会停止并保留诊断，不覆盖未知内容。
此补丁只面向当前已初始化 Profile；创建全新 Profile、修复安装包或重装请使用完整发行包。

验证范围
实际交付验证结果见随补丁提供的 qualification-evidence.json。上游真实长会话恢复仍取决于服务端响应，不把合成测试视为真实上游成功。

Source: xvklove/open-deepseek-harness-desktop, tools/windows-minis-rc5-patch.
The patch preserves original bundled-plugin versions and does not contain credentials.
'''
(args.out / 'README.txt').write_text(readme, encoding='utf-8', newline='\n')
evidence_file = args.out / 'qualification-evidence.json'
if args.evidence:
    results = [json.loads(file.read_text(encoding='utf-8-sig')) for file in args.evidence]
    engine_sha = hashlib.file_digest((args.out / 'patch.mjs').open('rb'), 'sha256').hexdigest()
    manifest_sha = hashlib.file_digest((args.out / 'manifest.json').open('rb'), 'sha256').hexdigest()
    if not all(item.get('passed') is True and item.get('platform') == 'win32' and item.get('arch') == 'x64'
               and item.get('patchEngineSha256') == engine_sha and item.get('manifestSha256') == manifest_sha for item in results):
        raise ValueError('Evidence must qualify these exact patch files successfully on native Windows x64.')
    evidence_file.write_text(json.dumps({'schema': 'open-dsh/windows-minis-rc5-patch-evidence/v1', 'results': results}, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
else:
    evidence_file.unlink(missing_ok=True)
sums = []
for p in sorted(args.out.rglob('*')):
    if p.is_file() and p.name != 'SHA256SUMS':
        sums.append(hashlib.file_digest(p.open('rb'), 'sha256').hexdigest() + '  ' + p.relative_to(args.out).as_posix())
(args.out / 'SHA256SUMS').write_text('\n'.join(sums) + '\n', encoding='ascii', newline='\n')
archive = args.out.parent / 'DeepSeek-Harness-Minis-rc.5-Windows-x64-Patch.zip'
with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for p in sorted(args.out.rglob('*')):
        if p.is_file():
            info = zipfile.ZipInfo(p.relative_to(args.out).as_posix(), date_time=(2026, 12, 3, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            z.writestr(info, p.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
print(json.dumps({'archive': str(archive), 'size': archive.stat().st_size, 'sha256': hashlib.file_digest(archive.open('rb'), 'sha256').hexdigest()}, indent=2))
