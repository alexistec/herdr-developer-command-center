# Examples

All values here are synthetic.

## An agent reloads a Flutter app (`flutterctl`)

```sh
node ~/.config/herdr-app/mods/flutter/flutterctl.mjs list
# {"ok":true,"op":"list","result":[{"session":"1a2b3c4d","alive":true,"project":"/Users/example/Projects/sample_app","device":"A0A0A0A0-1111-4222-8333-444444444444","deviceName":"iPhone 17 Pro","phase":"running"}]}
node ~/.config/herdr-app/mods/flutter/flutterctl.mjs reload --session 1a2b3c4d \
  --project /Users/example/Projects/sample_app --device A0A0A0A0-1111-4222-8333-444444444444
# {"ok":true,"op":"reload","session":"1a2b3c4d","result":{"what":"reload","ms":105,"message":"Reloaded 3 of 1490 libraries"}}
```

The skill `skills/herdr-flutter-workflow` teaches agents this protocol.

## Allow Git writes in one repository

`~/.config/herdr-app/powertools-policy.json` (created from `config/examples/powertools-policy.example.json`):

```json
{
  "writes": true,
  "github": false,
  "aiMessage": false,
  "htmlPreview": false,
  "writeRepos": [{ "root": "/Users/example/Projects/sample-app", "remote": "/Users/example/Remotes/sample-app.git", "disableHooks": false }],
  "denyRepos": ["/Users/example/Work/*"]
}
```

Each write is still confirmed in a dialog. Repositories under `denyRepos` stay read-only.

## Agent Ask in some spaces only

`~/.config/herdr-app/asks.json`: Agent Ask only watches the spaces listed (by name or id) in
`"scope": { "spaces": ["Sample App"] }`. The example ships with an empty list, so it watches nothing
until you add your spaces. Keep `"external": { "enabled": false }` to classify questions locally only.

## Install only the Git and editor tools with the layout

```sh
scripts/install.sh --components power-tools,layout --dry-run
scripts/install.sh --components power-tools,layout
```
