# Flixly CLI

An experimental, dependency-free command-line client for the [Flixly public API](https://www.flixly.ai/developers). Discover models, inspect your credit balance, estimate costs, submit a generation, resume a job and download its result. MIT licensed.

This is client software for the hosted Flixly service. You need your own account, API key and credits. This repository does not include the hosted application or its generation service.

## Install from GitHub

Requires Node 18 or newer and Git. This package is not published on npm yet.

```sh
npm install --global github:flixlyai/cli
flixly help
flixly models --type image --json
```

Or clone and run without installing dependencies:

```sh
git clone https://github.com/flixlyai/cli.git
cd cli
node src/cli.mjs help
```

## Authentication

Create your own key under [Flixly Settings → API keys](https://www.flixly.ai/dashboard/settings/api-keys). Set `FLIXLY_API_KEY` through your shell's secret-management facility or CI secrets. The CLI never asks for your Flixly password, writes your key to disk or accepts it as a command-line argument. Browser login is not implemented in this release.

Anonymous model discovery does not need a key. Account, authenticated estimates and generation do. Use a separate revocable key for CI and configure its spending limits in Flixly.

## Commands

| Command | Purpose |
| --- | --- |
| `models [--type image\|video\|audio\|3d] [--search TEXT]` | Current catalog; authenticated requests include credit estimates. |
| `account` | Available credits and account limits. |
| `quote --model ID --prompt TEXT` | Catalog credit range, **not an exact request quote**. |
| `generate --model ID --prompt TEXT --max-credits N` | Compare the catalog estimate with N, then submit and wait/download. |
| `generate ... --yes` | Explicitly submit without the local estimate guard. |
| `generate ... --dry-run` | Inspect the request and catalog estimate without starting a job. |
| `resume [--state FILE]` | Continue an existing job without resubmitting. |
| `status --id ID` | Inspect an existing job. |
| `download --id ID [--out DIR]` | Download a completed job. |

Use `--json` for machine-readable command results. Progress and errors go to stderr; the process exit code describes failures. Human-readable listing output is intended for people; use JSON for scripts. Generation inputs and supported models/settings are defined by the public API and may change.

```sh
flixly models --search flux --json
flixly quote --model flux-dev --prompt 'A red bicycle on a cream background'
flixly generate --model flux-dev --prompt 'A red bicycle on a cream background' \
  --max-credits 10 --dry-run --json
# Remove --dry-run only when you intend to spend credits.
flixly resume --state .flixly-cli-state.json --out ./downloads --json
```

Select a currently supported model ID from `models`; the example ID is illustrative.

### Options and recovery

Pass model-specific JSON using `--input '{"aspect_ratio":"1:1"}'` or `--input-file options.json`. **`--input-file` reads JSON settings, not a local media upload.** Media URL inputs depend on the chosen public API model. Direct local image/video/audio upload flags are not implemented.

Use `--type` for a supported task type, `--no-wait` to return after submission, `--timeout SECONDS` to bound polling, `--out DIR` for downloads, and `--state FILE` to track separate jobs. Do not run concurrent commands against the same state file.

The state file is created before submitting and updated as a job progresses. It excludes your key and hashes the top-level prompt, but can contain input options, URLs and result metadata: treat it as private. Resume with the same `FLIXLY_API_URL` and account. Downloads never receive the API key.

A lost submission response can leave the outcome unknown. The CLI stops instead of automatically repeating a potentially charged request. Check your Flixly history first. `--force-resubmit` is an explicit override for a new submission after you confirm it is necessary; it can create another charge.

### Pricing limitation

`quote`, `--dry-run` and `--max-credits` use the catalog range, not a binding quote for your exact duration, resolution or other settings. **`--max-credits` is a local estimate guard, not a server-enforced maximum charge.** Configure per-key account spending limits when a strict budget matters. A dry run reads discovery data but creates no generation and spends no generation credits.

### Environment and exit codes

| Variable | Default |
| --- | --- |
| `FLIXLY_API_KEY` | Your own key; optional for anonymous `models`. |
| `FLIXLY_API_URL` | `https://www.flixly.ai`; use a custom endpoint only if you trust it with your key. |

HTTPS is required, with HTTP loopback permitted for development. Requests refuse redirects.

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Other error |
| 2 | Usage or estimate guard |
| 3 | Invalid, missing or revoked credential |
| 4 | Insufficient credits or account spending limit |
| 5 | Rate limit |
| 6 | Not found |
| 7 | Failed or blocked generation |
| 8 | Submission outcome unknown; inspect before retrying |
| 75 | Still processing; resume later |

## Development

Use Node 22.12 or newer for the test tooling:

```sh
npm ci
npm run check
npm pack --dry-run
```

Tests use synthetic fixtures and do not spend credits. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

For assistant integrations, see [Flixly MCP](https://github.com/flixlyai/mcp).
