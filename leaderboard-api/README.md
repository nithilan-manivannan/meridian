# Meridian Leaderboard API

Express + MongoDB backend for the Meridian static site. It preserves lifetime focus totals while maintaining season scores and day-level focus aggregates.

## Season timing and data retention

Season 2 starts at **2026-11-30 00:00:00 Asia/Kolkata (IST)**. The first request or scheduled activation after that instant snapshots the top two Season 1 members, preserves all existing lifetime totals, and starts Season 2 scores at zero. The current leaderboard returns the active season's score; `allTimeSeconds` remains the cumulative lifetime value. Season 1 champions are exposed by `GET /season` after rollover.

Day-level focus tracking begins when the updated API is deployed. The database contains no historical daily records, so earlier all-time totals cannot be broken down retroactively by date or weekday. Daily summaries and streaks only include focus time recorded by the updated `/tick` endpoint.

## Endpoints

- `GET /leaderboard` — current-season standings, ordered by season score, with `userId`, `name`, `totalSeconds` (current season), `seasonSeconds`, `allTimeSeconds`, and `seasonNumber`.
- `GET /season` — active season metadata and the Season 1 top-two snapshot once Season 2 has started.
- `GET /stats/:userId` — all-time and active-season totals, current rank, best/least active recorded day, weekday totals, study-day count, streak, average per tracked day, and up to 14 recent tracked days. The response notes that pre-deployment history is unavailable.
- `POST /join` — body `{ "name": "YourName" }`. Resumes an existing normalized account and returns its identity and current totals. New names are not created by this endpoint.
- `POST /sync` — body `{ "userId": "...", "totalSeconds": 1234 }`. Merges a legacy device total using `$max`; it never reduces lifetime focus. Before the Season 2 cutoff, it also preserves the Season 1 score. Send `0` to read the canonical total without changing it.
- `POST /tick` — body `{ "userId": "...", "seconds": 10, "tickId": "unique-id" }`. Accepts 1–60 second batches. A recent repeated `tickId` is idempotent; clients should retain and retry the same ID and seconds until acknowledged. Requests without `tickId` retain the legacy 20-second guard for older clients. Accepted ticks update lifetime, season, and IST-day totals.
- `GET /` — health message.

## Environment variables

- `MONGODB_URI` (required) — MongoDB connection string, such as MongoDB Atlas.
- `PORT` — provided by Render automatically.

## Run locally

```bash
npm install
# Set MONGODB_URI in your environment, then:
npm start
```

## Deploy on Render

1. Connect this repository as a Render Web Service.
2. Use `npm install` as the build command and `npm start` as the start command.
3. Set `MONGODB_URI` in the service environment.
4. Deploy and use the service URL as the frontend API base.

CORS is enabled for browser requests. Existing normalized names resume the same member across devices. Deploy the API before the frontend: the new UI uses `/season` and `/stats/:userId`, and sync batches every 10 seconds with idempotent tick IDs. A frontend-only rollout to the old API will not provide season or daily-stat behavior.
