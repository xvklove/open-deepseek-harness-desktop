# Windows rc.5 Minis 补丁

[English](README.md) | 中文

本参考文档介绍面向已初始化官方 `odsh-v0.2.2-rc.5` 安装的 Windows x64 离线补丁。完整发行包的构建由[桌面打包指南](../../apps/desktop/README.zh.md#desktop-packages)说明。用户操作说明作为 `README.txt` 随补丁归档交付。

## 兼容性与恢复

构建器固定两个输入 ZIP 的哈希，生成九个文件的差分。预装插件 manifest（元数据清单）保留所有原版条目，仅新增 Minis 恢复插件。补丁引擎在替换前校验原文件、保持不变的运行时文件、差分载荷、重建文件和已初始化 Profile 的元数据，并保留凭据、设置、会话及显式环境覆盖。

应用补丁前，请关闭全部桌面程序及关联的 Harness 进程。每次操作持有独占锁，预先重建所有目标，并将原文件保存在安装目录的 `.minis-rc5-patch` 中。替换失败会立即尝试回滚。若发生硬中断，确认记录的进程已退出，移除遗留操作锁后运行回滚；已准备和部分应用的事务均支持恢复。

补丁审计全部原版 startup 插件后，重置桌面同版本准备记录。下一次正常启动由现有 Profile 事务安装恢复插件；该过程可能需要访问 registry 获取传递依赖。原版预构建 Profile 的指纹与合并后的插件清单不同，因此全新 Profile 需要完整发行包。

重新启动桌面前，回滚会恢复程序文件和准备记录。桌面已安装恢复插件时，先通过插件管理移除 `@local/minis-turn-recovery`，再执行回滚。回滚保留启动后发生的 Profile 编辑。

## 构建与资格验证

Python 3.11 或更新版本用于构建载荷和归档，Node 24 用于引擎测试。输入 ZIP 与生成目录分开保存。构建器独立重放每个差分，将完整重建文件与预期字节及 SHA-256 比较。

```sh
python3 tools/windows-minis-rc5-patch/make-package.py --base ORIGINAL.zip --target MINIS.zip --out PATCH/package
node --test tools/windows-minis-rc5-patch/patch.test.mjs
```

[原生 Windows 资格验证](../../.github/workflows/windows-minis-rc5-patch.yml)下载固定的发行包，测试失败处理、重建真实文件、运行打包后的 Electron 和恢复探针，并在一次性安装目录和 Profile 中执行原版到补丁版的桌面启动。就绪断言要求 Web、客户端及事件派发就绪后，出现对应的首次启动或升级提交日志；专项检查排除错误的提交类型和不完整的就绪状态。启动测试在关闭前保存所属子进程的句柄，等待外部工具退出，并在清理未完成时保留最初的失败原因。CMD 启动器使用原生命令字符串引号，支持含空格和非 ASCII 字符的路径。最终归档包含成功的资格验证 JSON 和校验和。恢复测试模拟上游响应，真实长会话的服务端行为需要另外观察。

```sh
python3 tools/windows-minis-rc5-patch/make-package.py --evidence FILE_QUALIFICATION.json STARTUP_QUALIFICATION.json
```
