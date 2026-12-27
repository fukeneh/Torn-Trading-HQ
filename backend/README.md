# Torn Trading HQ API (first backend foundation)

This Node.js service keeps the Torn API key on the server and provides a small, rate-limited API for the static website.

## Endpoints
- `GET /health` — service health and whether a Torn key is configured (never returns the key).
- `GET /api/items` — Torn item catalogue.
- `GET /api/market/:itemId` — current Torn item-market listings for one item; cached for 30 seconds.

## Render setup
Create a Render Web Service from this repository:
- Root Directory: `backend`
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`
- Add `TORN_API_KEY` in Render Environment using your Torn API key.
- Add `FRONTEND_ORIGIN=https://torn-trading-hq.onrender.com`.

Do not put the Torn API key in `index.html`, GitHub, a screenshot, or a chat message.

This is the initial live-data connection. Database-backed trade history and user login are the next backend milestones; do not store private trade records in this first public API until authentication is added.
