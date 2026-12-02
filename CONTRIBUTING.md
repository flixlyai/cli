# Contributing

Use Node 22.12 or newer for development. Run `npm ci` then `npm run check`.
Tests use synthetic credentials and mocks, never paid Flixly generations.
Runtime client support starts at Node 18.

Keep this repository a public client using documented Flixly endpoints.
Do not add hosted application source, account exports, real prompts/media,
credential files, environment snapshots, provider integrations or billing data.
Use synthetic fixtures. Never log credentials or forward them to media downloads.
Include regression coverage for behavior changes.

For vulnerabilities use the private route in SECURITY.md.
