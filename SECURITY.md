# Security

Report vulnerabilities privately through [GitHub](https://github.com/flixlyai/cli/security/advisories/new).
Do not include live credentials or customer data in public issues.

This repository contains public client code only. The hosted Flixly service
requires your own account and credentials. No account key, provider credential
or hosted server configuration is distributed here.

Keep your key in your environment or a secret manager. Use a separate revocable
key for CI; configure spending limits in Flixly. Result URLs, job state and
media may contain private user content: keep them outside version control.

Custom endpoints receive your key: use only servers you control or trust.
Authenticated calls refuse redirects and require HTTPS, except HTTP loopback
for testing. Media downloads never include the API key.

Before release, run `npm run check:public`, inspect `npm pack --dry-run`, and
run `gitleaks dir . --redact` and `gitleaks git . --redact`.
Never copy the hosted application's Git history into this repository.
