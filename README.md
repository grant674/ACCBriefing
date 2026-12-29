# ACC Daily Briefing (v2)

Pulls Arizona Corporation Commission activity straight from ACC systems every morning,
summarizes it in plain language with Claude (via Netlify AI Gateway), and shows a briefing
you can copy into Gmail with formatting and links intact.

## What it pulls
- **Docket activity, last 48 hours (Mondays: since Friday 6:00 AM)** — eDocket's own data feed (`efiling.azcc.gov/api/eDocket/GetRecentDockets`),
  plus each docket's newly filed documents (type, filer, party, date) with direct links.
- **Events & hearings, today + 7 days** — the ACC calendar feed (`GetDates`), with rooms, dockets and dial-in lines.
- **ACC press releases, last 48 hours (Mondays: since Friday)** — azcc.gov/news/home, full release text summarized.
- **Local press, last 48 hours (Mondays: since Friday)** — a general Claude web search plus a separate search of each outlet in `OUTLETS`
  (`netlify/lib/briefing.mts`): ABC15, Arizona's Family, Arizona Republic, KJZZ, FOX 10, Phoenix New Times, Phoenix Business Journal.
  azcentral.com blocks the search tool, so Republic stories are only found where other sites republish them. Any article whose link didn't come from the actual
  search results is dropped. Articles are then grouped by story and only the best source for each is kept.

The report's section order is set in `renderHtml` (`netlify/lib/briefing.mts`): At a glance, In the news
(press coverage, then ACC press releases), Events and hearings, Docket activity.

## How it runs
- `netlify/functions/daily-briefing.mts` — scheduled, 6:00 AM Arizona (13:00 UTC; Arizona has no DST).
- `netlify/functions/generate.mts` — background function (up to 15 min) that builds the briefing and saves it to Netlify Blobs.
- `netlify/functions/briefing.mts` — `GET /api/briefing` returns the latest briefing (or `?date=YYYY-MM-DD`).
- `netlify/lib/briefing.mts` — data collection, Claude calls, and email-safe HTML rendering.

## Deploy (from this folder, in a normal terminal)
```
npx netlify-cli login
npx netlify-cli deploy --build --prod --site fd4c49c6-6da3-43ea-a983-b3503a5b8b08
```

## AI credentials
By default the Anthropic SDK uses the credentials Netlify AI Gateway injects (credit-based plans, after the first
production deploy). To use your own Anthropic key instead, set `ANTHROPIC_API_KEY` in
Site configuration → Environment variables (scope: Functions) and redeploy. Optional: `BRIEFING_MODEL` to pin a model.

## Email delivery (Resend)
- `netlify/functions/send-briefing.mts` — scheduled 8:30 AM Arizona, Monday–Friday (15:30 UTC, cron `30 15 * * 1-5`); the briefing builds at 6:00 AM, leaving time to add a note.
  Sends today's briefing once per day. If today's build failed or the summaries failed, it goes to the
  team only, marked "[Not sent]" / "[Held for review]", and never to the distribution list.
- `POST /api/send-test` — sends the latest briefing to the team only (max one per 10 minutes).

Netlify environment variables (Site configuration → Environment variables, scope: Functions):

| Variable | Value |
|---|---|
| `RESEND_API_KEY` | API key from resend.com → API Keys (sending access) |
| `BRIEFING_FROM` | optional; default `Pacheco ACC Briefing <briefing@pachecoventuresaz.com>` |
| `BRIEFING_REPLY_TO` | team addresses, comma-separated. Replies go to all of them; they're on the To: line. |
| `BRIEFING_RECIPIENTS` | optional extra distribution addresses; the main list is managed in the Compose panel |

Resend setup: add and verify the domain `pachecoventuresaz.com` (Resend shows the SPF/DKIM DNS records to add).

## Compose panel (notes and manual sends)
Open the site with `#send` (e.g. https://accbriefing.netlify.app/#send) and enter the passcode
(`BRIEFING_ADMIN_CODE` in Netlify). From there:
- **Note**: text shown in a box above the briefing in the email.
- **Save for 8:30 AM email**: the note rides on the next scheduled send, then clears itself.
- **Send preview to team**: emails the latest briefing (with the note) to the team only.
- **Send to everyone now**: emails it to the team + distribution list; the 8:30 AM send won't resend that briefing.
- **Distribution list**: paste addresses to add (commas/new lines; duplicates, team addresses and malformed
  entries are skipped), remove with one click. Stored in Netlify Blobs (`distro`). Each recipient gets their
  own copy via Resend's batch API (100 per batch), so nobody sees anyone else's address; replies go to the team.

| Variable | Value |
|---|---|
| `BRIEFING_ADMIN_CODE` | passcode for the Compose panel (secret) |

## Holiday pause

Set the Netlify environment variable `BRIEFING_PAUSE_UNTIL` to the first day back (YYYY-MM-DD) and redeploy. Before that date (Arizona time) the 6:00 AM build and the 8:30 AM email both skip; "Send to everyone now" still works, and the Compose panel shows the pause. Clear or leave the variable afterward (a past date does nothing).
