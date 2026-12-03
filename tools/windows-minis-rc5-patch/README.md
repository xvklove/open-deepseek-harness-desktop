# Windows rc.5 Minis patch

English | [中文](README.zh.md)

This reference covers the offline Windows x64 patch for an initialized official `odsh-v0.2.2-rc.5` installation. The [Desktop package guide](../../apps/desktop/README.md#desktop-packages) owns full distribution packaging. User instructions ship as `README.txt` inside the patch archive.

## Compatibility and recovery

The builder pins both source ZIP hashes and emits nine file deltas. The bundled-plugin manifest preserves every original entry and adds only Minis recovery. The patch engine validates original files, unchanged runtime anchors, payloads, reconstructed files, and initialized Profile metadata before replacement. It preserves credentials, settings, sessions, and explicit environment overrides.

Close all Desktop and associated Harness processes before applying the patch. Each operation holds an exclusive lock, stages every target, and saves original files under the installation's `.minis-rc5-patch` directory. Replacement failures attempt immediate rollback. For a hard interruption, confirm the recorded process has exited, remove its stale operation lock, and run rollback; prepared and partially applied transactions are recoverable.

The patch resets the same-version Desktop preparation record after auditing all original startup plugins. The next normal Desktop startup installs recovery through the existing Profile transaction. This startup can require registry access for transitive dependencies. Fresh Profiles require the full distribution because the original prebuilt Profile fingerprint does not match the merged plugin manifest.

Before restarting Desktop, rollback restores program files and the preparation record. After Desktop has installed recovery, remove `@local/minis-turn-recovery` through plugin management before rollback. Rollback preserves subsequent Profile edits.

## Build and qualification

Python 3.11 or newer builds the payloads and archive; Node 24 runs engine tests. Input ZIPs remain separate from generated output. The builder independently replays every generated delta and compares the complete reconstructed file with its intended bytes and SHA-256.

```sh
python3 tools/windows-minis-rc5-patch/make-package.py --base ORIGINAL.zip --target MINIS.zip --out PATCH/package
node --test tools/windows-minis-rc5-patch/patch.test.mjs
```

[Native Windows qualification](../../.github/workflows/windows-minis-rc5-patch.yml) downloads the pinned distributions, tests failure handling, reconstructs real files, runs packaged Electron and recovery probes, and exercises original-to-patched Desktop startup in a disposable installation and Profile. Readiness requires the corresponding first-start or upgrade commit after web, client, and event-dispatch readiness; focused checks reject the wrong commit kind and incomplete readiness. The startup fixture captures owned descendant process handles before shutdown, waits for external tools to exit, and retains the primary failure if cleanup is incomplete. CMD launchers receive native command-string quoting for paths containing spaces and non-ASCII characters. The final archive includes successful qualification JSON and checksums. Recovery tests simulate upstream responses; real long-session server behavior is a separate observation.

```sh
python3 tools/windows-minis-rc5-patch/make-package.py --evidence FILE_QUALIFICATION.json STARTUP_QUALIFICATION.json
```
