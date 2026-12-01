# ADR-051: Labyra Bench self-update: signed manifest, staged files, hand-off restart

> **Status**: Accepted (code ready; needs the update key and a first published release)
> **Date**: 2026-12-02
> **Phase**: bench-2

## Context

Labyra Bench ships as a folder (Go launcher + single-page app). Users had to download a zip for every release. Every release
rebuilds the launcher (the reader version is compiled in), so an update must be able to replace the running executable.

## Decision

| Question | Decision |
|---|---|
| Install | Windows installer (NSIS, 64-bit), per user, fixed folder `%LOCALAPPDATA%\Programs\Labyra Bench`: no admin rights, and the program can write its own folder. Start menu + desktop shortcuts, uninstall entry under HKCU. |
| What is published | Per platform (`windows-amd64`, ...): `update/<platform>/manifest.json` (version, every file: path, SHA-256, size, optional one-line notes) and `manifest.sig` (Ed25519 over the exact bytes). Files are content-addressed: `update/files/<sha256>`, cached immutable. Hosting target `bench`. |
| Trust | A separate Ed25519 key (not the licence key). Its private half stays on the owner's computer; `publish-update.mjs` signs. The launcher embeds the public key. Unsigned, foreign-signed, wrong-platform, path-escaping or not-newer manifests are refused (no rollback to an older signed manifest). |
| Download | At start (+20 s) and every 12 h. Only files whose hash differs are fetched, into `<root>/.lb-update/stage`, each checked against its hash. |
| Apply | On «Khởi động lại để cập nhật», or at the next start if the app was closed. Current files move to `.lb-update/prev-<version>` (Windows allows renaming a running .exe), staged ones move in. The launcher starts the new one, which takes the port over (existing takeover, now keyed on the reader version too). If the new launcher does not answer within 60 s, the files are moved back and the old one keeps serving; that version is not offered again in this run. |
| Read-only folder | (zip unpacked somewhere not writable) The page says a new version exists and points to the installer. |

## Consequences

- Losing the update private key means installed copies can no longer update; users must reinstall once with a launcher carrying a new key.
- Hosting holds only the files of the current release per platform; `publish-update.mjs` removes unreferenced blobs.
- The installer and the executable are not code-signed yet: Windows SmartScreen warns on first run. Code signing is a separate, paid step.
