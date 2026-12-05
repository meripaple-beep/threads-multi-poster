# Threads Multi-Poster

One post, rewritten per account, published on a schedule. Self-hosted Threads multi-account poster.

Write one draft, and the app rewrites it per account with AI, then publishes each account on a time delay. Includes account groups, per-account daily caps (default 10), and a button-style UI.

## What it does

- Connect multiple Threads accounts
- Write once, AI rewrites per account
- Schedule publishing with time delays
- Account groups with toggle buttons and [+ @name] / [×] member management
- Per-account daily post cap with [-] / [+] controls (default 10)
- Reply and mention management

## Status

- Lint: 0 errors
- Tests: 38/38 passing
- Meta developer app: SOPIPY, Threads API permissions added, development mode
- Testers: 18 invited, 17 accepted

## Install (Mac mini)

See `MACMINI_INSTALL.md` for the full install guide.

Quick start:

```bash
cd app
npm install
npm run setup
npm start
```

Set the Threads App ID / Secret with `npm run setup`. Do not commit secrets. Use `.env` locally only — it is gitignored.

## Built with

Node.js, Threads API, Grok Build.

## License

Private project — for personal use.
