---
name: msh-config
description: Inspect and change MES-Homework local settings with msh config, msh black and msh protect. Use when the user asks to customize msh or configure the MES server.
---
<!-- msh-managed-skill: installed by @turtlelnc/msh; edits are replaced on upgrade. -->

# MES-Homework configuration

`msh` manages the MES-Homework server that hosts this workspace. The same
configuration is shared by the CLI, the server and the embedded Codex.cpp
WebUI, so changes made here affect the next server start.

Never read, print or change `APP_SECRET`, `DATA_DIR` or `NODE_ENV`; they are
marked as critical. Do not paste secrets into chat. If a value is already
stored, treat it as sensitive even though `msh config` masks it.

## Inspect

```sh
msh config list
msh config get PORT
msh config get cliLanguage
msh config path
```

Uppercase keys live in the `.env` file used by the server. Lowercase or dotted
keys live in `msh.json` (for example `cliLanguage`, `serverLanguage`).

## Change

```sh
msh config set PORT 8787
msh config set cliLanguage en
msh config set serverLanguage zh
msh config unset APP_ORIGIN
```

Values are saved immediately. Tell the user that `PORT`, `HOST` and other
server settings need a restart (`msh stop`, then the desired start mode).
Prefer `msh config` over editing files directly so the CLI and server stay in
sync.

## Network protection

```sh
msh black list
msh black add 203.0.113.7
msh black add 10.0.0.0/8
msh black remove 203.0.113.7
msh black off
msh protect status
msh protect set 120 60 60
msh protect on
```

Blacklist and protection changes apply within about two seconds while the
server is running. Behind cloudflared or another reverse proxy, set
`TRUST_PROXY_HOPS` so limits use the client IP instead of the proxy address.

## Rules

- Confirm with the user before allowing a blacklist entry or rate limit that
  could lock people out.
- Do not run `msh stop`, `msh install`, `msh change` or `msh codexcpp update`
  unless the user explicitly asks; they interrupt the service or change the
  installed program.
- Use `msh config` for MES settings. Codex.cpp's own settings remain in
  `~/.codex-cpp` and are managed from its WebUI.
