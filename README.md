# pi-kimi-coder

A small pi package that adds the Kimi Coding Plan as a custom provider using Kimi login credentials instead of a standard API key.

## What it does

- registers a `kimi-coder` provider in pi
- supports `/login kimi-coder`
- uses Kimi's device authorization flow
- refreshes access tokens automatically
- optionally reuses `kimi-cli` credentials from `~/.kimi/credentials/kimi-code.json`
- exposes:
  - `kimi-coder/kimi-for-coding`
  - `kimi-coder/kimi-k2.5`

## Install

```bash
pi install git:github.com/mkw2000/pi-kimi-coder
```

## Use

```bash
pi
/login kimi-coder
/model kimi-coder/kimi-for-coding
```

If you already use `kimi-cli`, the extension will try to import credentials automatically.

You can also skip OAuth and provide a token directly:

```bash
export KIMI_CODER_API_KEY=...
pi
/model kimi-coder/kimi-for-coding
```

## Notes

This package relies on Kimi's current coding-plan auth and API endpoints. If Moonshot changes those endpoints, headers, or client identifiers, the extension may need updates.
