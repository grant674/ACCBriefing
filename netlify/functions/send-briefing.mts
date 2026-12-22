// Scheduled: emails the briefing at 8:30 AM Arizona, Monday–Friday only (15:30 UTC; Arizona has no DST,
// and 15:30 UTC falls on the same calendar day as 8:30 AM in Arizona, so 1-5 means Mon–Fri there).
// It builds at 6:00 AM, which leaves time to add a note in the Compose panel. Scheduled functions can't be called by URL, so nobody can
// trigger a send to the distribution list from outside.
import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { azDate, pausedUntil } from "../lib/briefing.mts";
import { sendBriefingEmail, loadDistro } from "../lib/email.mts";

export default async () => {
  const paused = pausedUntil();
  if (paused) { console.log(`Briefings paused until ${paused}; no email today`); return; }
  const store = getStore({ name: "acc-briefing", consistency: "strong" });
  const today = azDate(Date.now());
  const sentKey = `sent/${today}`;
  // Claim the day atomically: if a manual "Send to everyone now" (or an earlier run) already
  // claimed it, this write is refused and nothing is sent, so no duplicate at 8:30.
  const claim = await store.setJSON(sentKey, { state: "sending", by: "scheduled", at: Date.now() }, { onlyIfNew: true });
  if (!claim.modified) { console.log(`Already sent (or sending) for ${today}; skipping`); return; }

  const briefing: any = await store.get("latest", { type: "json" });
  const status: any = await store.get("status", { type: "json" });
  // A note saved from the Compose panel rides on the next morning's email, then is cleared.
  const saved: any = await store.get("note/next", { type: "json" });
  const note: string = saved?.text || "";
  let result: any;
  try {
    if (!briefing || briefing.date !== today) {
      // Today's build didn't finish: tell the team instead of sending yesterday's briefing to everyone.
      const fallback = briefing || { date: today, generatedAt: Date.now(), subject: "ACC Daily Briefing", html: "<p>No briefing available.</p>" };
      result = await sendBriefingEmail(fallback, {
        audience: "team", subjectPrefix: "[Not sent — needs attention] ",
        banner: `Today's briefing (${today}) didn't finish building${status?.error ? `: ${status.error}` : ""}. It was NOT sent to the distribution list. The most recent briefing is below; regenerate it on the site and forward it if needed.`,
      });
      await store.setJSON(sentKey, { audience: "team", reason: "no briefing for today", ...result, at: Date.now() });
    } else if (briefing.errors?.analysis) {
      // Summaries failed: hold it for the team rather than sending raw records to clients.
      result = await sendBriefingEmail(briefing, {
        audience: "team", subjectPrefix: "[Held for review] ", note,
        banner: "The plain-language summaries failed this morning, so this briefing was NOT sent to the distribution list. Regenerate it on the site and forward it if it looks right.",
      });
      await store.setJSON(sentKey, { audience: "team", reason: "analysis failed", ...result, at: Date.now() });
    } else {
      result = await sendBriefingEmail(briefing, { audience: "full", note, distro: await loadDistro(store) });
      await store.setJSON(sentKey, { audience: "full", note: !!note, ...result, at: Date.now() });
      if (note) await store.delete("note/next");
    }
    console.log(`Briefing email sent for ${today}:`, JSON.stringify(result));
  } catch (e: any) {
    console.error("Briefing email failed:", e);
    const error = String(e?.message || e);
    await store.setJSON(sentKey, { state: "failed", by: "scheduled", at: Date.now(), error });
    await store.setJSON("lastSendError", { date: today, at: Date.now(), error });
  }
};

export const config: Config = { schedule: "30 15 * * 1-5" };
