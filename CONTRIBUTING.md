# Contributing

Thank you for helping. Issues and pull requests are welcome.

## Ground rules

- Keep it local and safe: no network services, no new programs run without validated arguments, no
  `npx`/package downloads at run time, no `sudo`, no global installs, no `PATH` changes.
- Never stop a process you cannot prove you started.
- No secrets, personal paths, device identifiers, real project names or screenshots in code, tests
  or docs. Use synthetic data (`/Users/example`, `A0A0A0A0-1111-4222-8333-444444444444`,
  `example.invalid`).
- Keep changes focused; no unrelated refactors.
- Changes to files that came from another project keep their license and modification notices
  (see `docs/PROVENANCE.md`).

## Development

```sh
scripts/test.sh                       # every test (isolated: temporary folders, simulated tools)
node scripts/check-sensitive.mjs      # before every commit
scripts/install.sh --target /tmp/try-hdcc --skills-dir /tmp/try-skills --dry-run
```

Tests must create their own temporary folders and clean up only what they created; they must never
touch a real Herdr installation, a running session, a simulator or a device. Test sessions use unique
identifiers. Do not use wildcard cleanup.

**Run the full suite with no managed session active.** That means no Flutter session, no Metro
server and no React Native iOS operation started from Herdr (`launchctl list | grep dev.herdr.`
shows none). Some tests create real launchd jobs of your user. They record the jobs that existed
before they started (`tests/launchd-guard.mjs`): they never boot one out, and they check that
those jobs are still there when they finish. If a session of yours ends during the run (for example
an app that stops on the device), its job leaves that list and those tests fail. A session started
during the run can also interfere. The failure
is intended: do not weaken the guard. Run the suite again once no managed session is active.

## Notes on the code

Comments sometimes name development milestones (for example `M4.3` or `M5.3.2`) and acceptance
steps (`A2`, `A7`). They point at the history of a decision and are kept for that reason; they are
not needed to understand the code.

## Pull requests

Describe what changed and why, how you tested it (with which Herdr version), and update
`CHANGELOG.md` and `docs/COMPONENTS.md` when the behaviour or status of a component changes. By
contributing you agree that your contribution is licensed under the Apache License 2.0.
