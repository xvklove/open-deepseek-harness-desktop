---
description: "The Desktop Minis bundle configures the Minis-compatible route and default model, then preserves ordinary prepared requests while recovering long sessions. Open this page when packaging or validating the rc.5 Desktop preset."
kind: "package-bundle"
---

# Minis conversation recovery

English | [中文](README.zh.md)

## Summary

The Desktop Minis bundle configures `minis/gpt-6.1-sol`, stores its API key through the existing credentials service, and adds recovery for long conversations. The rc.5 integration also sets a 100-step per-Agent, per-turn core loop limit. Desktop ships this bundle as a local npm archive in its startup preset; no API key is included.

## Table of Contents

- [Install and use](#install-and-use)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="install-and-use"></a>
## Install and use

Desktop consumes this bundle from a pinned local npm archive in its managed startup preset. The Desktop bundled-plugin manifest owns the archive digest; the user's profile patch remains the higher-priority override layer.

### Build a local npm archive

From the repository root, create and inspect the archive before updating the Desktop manifest:

```sh
mkdir -p .artifacts/desktop-plugin-archives
npm pack --ignore-scripts --pack-destination .artifacts/desktop-plugin-archives ./apps/desktop/plugins/minis-turn-recovery
tar -tzf .artifacts/desktop-plugin-archives/local-minis-turn-recovery-1.0.2.tgz
```

The archive package version is 1.0.2. Its package export still points to `recovery-v1.0.1.js`, whose recovery implementation is byte-identical to the validated 1.0.1 source. The archive contains no API key. Desktop packaging and startup-preset registration are owned by the Desktop release integration.

### Default route and model

The bundle provides these defaults:

- Provider `minis` uses `openai-responses`, `https://api.xingchiapi.com/v1`, and `User-Agent: Minis/1.0`.
- Model `gpt-6.1-sol` declares `maxTokens: 131072`; this is the configured output capability and request default when a call does not specify its own output limit.
- No `contextWindow` is declared, so the adapter applies its generic 1,000,000-token profile fallback. This value has not been verified against the upstream service. An undeclared input modality defaults to text.
- New Agents default to `minis/gpt-6.1-sol`. A saved user selection or explicit Agent route takes precedence.
- `MINIS_API_KEY` is only a credential reference. Store the secret in the Models page or supply it in the launch environment; the bundle and archive contain no secret.
- The pi-ai directory continues to expose built-in providers alongside `minis`. A higher-priority patch that replaces the complete `llm-pi-ai` row config must restate every provider profile it intends to retain.

### Recovery behavior

- At 80 assistant messages in the Minis history, the plugin requests native durable compaction before the next model step.
- The plugin recognizes `session_turn_limit_exceeded` specifically. It retries a failed step at most once and only after compaction changes the durable session surface.
- Ordinary chat, tool continuation, title generation, and short summaries call the original `next()` continuation. They keep the prepared adapter snapshot, request object, messages, and `sessionId`.
- Only a long Minis compaction request is projected: the selected transcript becomes quoted JSON data, tool declarations are removed, image attachments are retained, and the final summary instruction remains separate.
- The auxiliary compaction request keeps the caller's original `sessionId`.
- Other providers keep their existing request path. The core loop admits at most 100 model steps per Agent turn and rejects the proposed 101st step before opening it; transport retries remain within one step.
- Disposing the plugin aborts and drains its active compaction work. Removing the bundle does not delete saved credentials, session history, or durable summaries.

### Roll back

Remove or disable the Desktop startup preset entry to remove this bundle's recovery hooks and defaults. A higher-priority user patch can also replace the targeted rows; each patch replaces a row's complete config rather than merging individual fields.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle patch enables `compaction-basic` and `command-compact`, adds the Minis route to `llm-pi-ai`, selects its model through `agent-default-model`, and mounts the recovery plugin. The package export keeps the versioned recovery module URL stable across distribution updates. Ordinary streams delegate through the active waterfall; only the native compactor's long auxiliary request is projected.

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Desktop bundle rows and Minis defaults |
| [`recovery-v1.0.1.js`](recovery-v1.0.1.js) | Recovery and long-summary projection |
| [`test.mjs`](test.mjs) | Recovery behavior unit tests |
| [`runtime.test.mjs`](runtime.test.mjs) | Installed rc.5 Cordis and LlmRuntime dispatch tests |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read the [DSH turn-flow architecture](../../../../docs/architecture.md#turn-flow) for step admission and the [Desktop package guide](../../README.md#desktop-packages) for native package verification.

-----

<a id="model-experience"></a>
## Model Experience

Ordinary requests add no recovery-specific model input. A long auxiliary compaction request sends the selected history as quoted user content, with the original session identity retained; the resulting durable summary becomes part of later model history.

## Known Limitations and Deferred Work

The installed-runtime tests use a synthetic adapter and do not contact Minis. The provider's 100-assistant-message upstream behavior and a real 100-turn recovery have not been verified. Windows x64 installation and runtime behavior require a native Windows run; macOS Intel and Windows x64 installers also require their respective native package checks.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The Desktop release integration owns the archive pin and startup-preset manifest entry. The local source package alone does not add that manifest entry.

</details>
