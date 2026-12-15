# Security

## Reporting a vulnerability

Please report vulnerabilities privately through the repository's GitHub security advisories
("Report a vulnerability"), not in a public issue. Include the version, the component and the steps
to reproduce. Expect an answer within a week.

## Security model

- **Local only.** Supervisors listen on owner-only Unix sockets in private (0700) folders. Metro is
  bound to loopback; LAN access is never enabled automatically. No debugging service is exposed to
  the network. The Flutter VM service token stays inside the supervisor and is redacted in logs.
- **No arbitrary commands.** Mods run a fixed set of programs with validated arguments (Git through
  an allow-list; Flutter, Metro, xcodebuild, simctl, adb with checked identifiers and paths). No
  `npx` or other command that can download packages; no `package.json` scripts are executed.
- **Ownership before action.** Only processes a supervisor started are stopped, after verifying their
  identity; nothing is stopped to free a port; launchd jobs are per session and never removed by
  wildcard.
- **Agents get narrow access.** `flutterctl` lets agents read status and logs and request Hot
  Reload/Restart; stopping needs a key only the panel holds. Agent Ask never sends an answer without
  a click.
- **Git writes are off by default**; when enabled they are limited to approved repositories and each
  is confirmed in a dialog bound to the repository's state.
- **Bounded logs, private files.** Logs are size-limited; runtime files are 0600 and folders 0700.
- **The installer** never uses `sudo`, never installs global packages, never edits shell
  configuration or `PATH`, writes only inside the Herdr folder, the skills folders and its own state
  folder, never writes through symbolic links, and backs up everything it replaces.

## What is never in this repository

API keys, tokens, SSH keys, Git credentials, agent authentication or conversation histories, terminal
histories, project source code, internal URLs, device identifiers, session files, process IDs, locks,
launchd jobs, logs, screenshots or backups. `scripts/check-sensitive.mjs` scans for these before any
publication; personal terms can be added locally in `config/sensitive.local.txt` (ignored by Git).
