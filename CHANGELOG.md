# Changelog

All notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-15

First public release of Developer Command Center for Herdr, tested with Herdr 0.1.21.

### Added
- Mods: Git Panel, Git Diff, File Editor, Editor Links and Files (Power Tools); Agent Ask (`asks`, `asks-dock`); Devices and its frames; Flutter Manager (`flutter`, supervisor, `flutterctl`, launchd sessions, Mobile Workspace); React Native (project discovery, Metro observer and manager, iOS Run Manager).
- The Developer Command Center layout (installed without the Skillshare panel when the Skillshare mod is absent).
- Skills `herdr-flutter-workflow` and `feature-planning` for Claude Code and Codex.
- `scripts/doctor.sh`, `install.sh`, `update.sh`, `rollback.sh` and `verify.sh`: manifest-based, idempotent, with backups, dry runs and conflict detection; no sudo, no global installs, no PATH changes.
- `scripts/check-sensitive.mjs`: a pre-publication scan for secrets and machine-specific data.
- Licensing: Apache-2.0 for original code; upstream notices kept (herdr-powertools Apache-2.0, herdr-agent-ask MIT, Lucide ISC); brand logos replaced by neutral icons.
- Tests: 337 tests for the mods and the installer and 19 for Agent Ask, all against isolated folders and simulated tools.
