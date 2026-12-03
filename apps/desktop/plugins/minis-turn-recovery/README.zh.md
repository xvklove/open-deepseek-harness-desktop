---
description: "Desktop Minis bundle 配置兼容接口与默认模型，在恢复长会话时保留普通请求的已准备派发。供打包或验证 rc.5 Desktop 预设的用户与维护者查阅。"
kind: "package-bundle"
---

# Minis 长会话恢复

[English](README.md) | 中文

## 摘要

Desktop Minis bundle 配置 `minis/gpt-6.1-sol`，通过现有凭据服务保存 API 密钥，并为长会话提供恢复逻辑。rc.5 集成还会将每个 Agent 每个 turn 的循环步数限制为 100。Desktop 在启动预设中以本地 npm 归档分发此 bundle；归档不含 API 密钥。

## 目录

- [安装与使用](#install-and-use)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待处理工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="install-and-use"></a>
## 安装与使用

Desktop 从托管启动预设中的本地固定 npm 归档加载此 bundle。Desktop bundled-plugin manifest 记录归档摘要；用户 profile patch 仍是优先级更高的覆盖层。

### 构建本地 npm 归档

在仓库根目录创建并检查归档，然后更新 Desktop manifest：

```sh
mkdir -p .artifacts/desktop-plugin-archives
npm pack --ignore-scripts --pack-destination .artifacts/desktop-plugin-archives ./apps/desktop/plugins/minis-turn-recovery
tar -tzf .artifacts/desktop-plugin-archives/local-minis-turn-recovery-1.0.2.tgz
```

归档包版本为 1.0.2。包导出仍指向 `recovery-v1.0.1.js`，其中恢复实现与已验证的 1.0.1 源码逐字节一致。归档不包含 API 密钥。Desktop 打包与启动预设注册由 Desktop 发行集成负责。

### 默认路由与模型

此 bundle 提供以下默认值：

- `minis` provider 使用 `openai-responses`、`https://api.xingchiapi.com/v1` 和 `User-Agent: Minis/1.0`。
- 模型 `gpt-6.1-sol` 声明 `maxTokens: 131072`；这是配置的输出能力，并作为调用未指定输出上限时的请求默认值。
- 此配置未声明 `contextWindow`，adapter 因此采用通用 profile 回退值 1,000,000 token。此值未经上游服务核实。未声明的输入模态按 text 处理。
- 新 Agent 默认选择 `minis/gpt-6.1-sol`。已保存的用户选择或显式 Agent 路由优先。
- `MINIS_API_KEY` 只是凭据引用名。请在 Models 页面保存密钥，或在启动环境中提供该凭据；bundle 和归档均不含密钥。
- pi-ai 目录继续公开内置 provider，`minis` 是额外路由。较高优先级 patch 若替换完整的 `llm-pi-ai` 行配置，必须重新声明希望保留的所有 provider profile。

### 恢复行为

- Minis 历史达到 80 条 assistant 消息时，插件会在下一模型步骤前请求原生持久化压缩。
- 插件只识别 `session_turn_limit_exceeded`。仅当压缩改变持久化会话表面后，才会重试失败步骤；每个失败步骤最多重试一次。
- 普通聊天、工具续轮、标题生成和短摘要都调用原始 `next()` continuation，并保留已准备的 adapter 快照、请求对象、消息和 `sessionId`。
- 只有 Minis 的长 compaction 请求会转换：选定的 transcript 序列化为引用数据的 JSON，工具声明被移除，图片附件保留，最终摘要指令仍单独传入。
- 辅助压缩请求保留调用方原始 `sessionId`。
- 其他 provider 保持现有请求路径。核心循环每个 Agent 每个 turn 最多准入 100 个模型步骤，并在打开拟执行的第 101 步前拒绝；传输重试仍属于原步骤。
- 卸载插件会中止并等待其活动压缩工作结束。移除此 bundle 不会删除已保存凭据、会话历史或持久化摘要。

### 回滚

移除或禁用 Desktop 启动预设条目即可撤回本 bundle 的恢复处理器和默认值。较高优先级用户 patch 也可替换目标行；每个 patch 都会替换该行的完整 config，而不是逐字段合并。

-----

<a id="understand-the-implementation"></a>
## 实现说明

<details>
<summary>实现细节 — 点击展开</summary>

Bundle patch 启用 `compaction-basic` 与 `command-compact`，向 `llm-pi-ai` 添加 Minis 路由，通过 `agent-default-model` 选择模型，并挂载恢复插件。包导出使用版本化恢复模块 URL，使分发更新间的模块标识保持稳定。普通流沿活动 waterfall 委派；只有原生 compactor 的长辅助请求会转换。

| 文件 | 作用 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Desktop bundle 条目和 Minis 默认配置 |
| [`recovery-v1.0.1.js`](recovery-v1.0.1.js) | 恢复和长摘要转换 |
| [`test.mjs`](test.mjs) | 恢复行为单元测试 |
| [`runtime.test.mjs`](runtime.test.mjs) | 已安装 rc.5 Cordis 和 LlmRuntime 派发测试 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

查看 [DSH turn flow 架构](../../../../docs/architecture.zh.md#turn-flow) 了解步骤准入；查看 [Desktop 打包指南](../../README.zh.md#desktop-packages) 了解原生安装包验证。

-----

<a id="model-experience"></a>
## 模型体验

普通请求不会增加恢复专用的模型输入。长辅助压缩请求会把选定历史作为引用数据的 user 内容发送，并保留原会话身份；生成的持久化摘要会成为后续模型历史的一部分。

## 已知限制与待处理工作

已安装 runtime 测试使用合成 adapter，不会连接 Minis。尚未验证上游 provider 对 100 条 assistant 消息的处理行为，也未验证真实 100 轮后的恢复。Windows x64 安装和运行行为需要在原生 Windows 环境测试；macOS Intel 与 Windows x64 安装包也分别需要对应平台原生包检查。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景 — 点击展开</summary>

Desktop 发行集成负责归档固定项和启动预设 manifest 条目。仅有本地源码包不会自动添加该 manifest 条目。

</details>
