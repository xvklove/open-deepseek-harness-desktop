#!/bin/sh
# Run from the repository root on an Intel Mac with Xcode Command Line Tools.
set -eu
for tool in node pnpm xcrun; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'Required tool missing: %s\n' "$tool" >&2; exit 1; }
done
node --input-type=module -e '
import { readFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
if (process.platform !== "darwin" || process.arch !== "x64") throw Error("Use macOS with native x64 Node; iOS and ARM64 Node cannot build this preset runtime");
if (manifest.version !== "0.2.2-rc.5") throw Error("Expected rc.5 source");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && minor < 9)) throw Error("Node >=24.9 required");
'
xcrun --find clang >/dev/null
export DSH_BUNDLED_PLUGINS_REFRESH=0
pnpm install --frozen-lockfile
pnpm run build:native-system
pnpm exec vitest run packages/core/agent-loop/tests/loop.spec.ts packages/llm/llm-pi-ai/tests/adapter.spec.ts packages/llm/llm-pi-ai/tests/discovery.spec.ts packages/llm/llm-pi-ai/tests/request-headers.spec.ts packages/llm/llm-pi-ai/tests/loader-composition.spec.ts
node --test apps/desktop/plugins/minis-turn-recovery/test.mjs
# Rebuild Host, Client and Desktop from this checkout, then embed that runtime.
ulimit -n 65536
pnpm run package:desktop:macos:x64
pnpm run build:check
runtime_test_root="$(mktemp -d "${TMPDIR:-/tmp}/dsh-minis-runtime.XXXXXX")"
trap 'rm -rf "$runtime_test_root"' EXIT HUP INT TERM
tar -xf .artifacts/desktop-runtime-darwin-x64.tar -C "$runtime_test_root"
DSH_INSTALL_DIR="$runtime_test_root/desktop-runtime-darwin-x64" "$runtime_test_root/desktop-runtime-darwin-x64/package-runtime/bin/node" --test apps/desktop/plugins/minis-turn-recovery/runtime.test.mjs
node apps/desktop/scripts/desktop-smoke.mjs contracts macos-x64
node apps/desktop/scripts/desktop-smoke.mjs package macos-x64
node apps/desktop/scripts/report-package-sizes.mjs .artifacts/desktop-macos/DeepSeek-Harness-macos-x64.dmg .artifacts/desktop-macos/DeepSeek-Harness-macos-x64.zip
