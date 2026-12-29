// Background function: builds the briefing (can take a few minutes) and saves it to Netlify Blobs.
import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { generateBriefing } from "../lib/briefing.mts";

const RUN_TIMEOUT_MS = 14 * 60_000; // treat a "running" status older than this as stale
// Netlify attaches the AI Gateway key to each request, and some requests (mostly after a deploy) arrive
// without it. Such a run asks for a fresh request after a pause instead of failing. Total wait: about 9 minutes.
const KEY_RETRY_DELAYS_MS = [5, 10, 20, 30, 60, 60, 90, 120, 120].map((s) => s * 1000);
const SITE_URL = (process.env.URL || "https://accbriefing.netlify.app").replace(/\/+$/, "");
const hasAiKey = () => Boolean(process.env.ANTHROPIC_API_KEY);
const COOLDOWN_MS = 5 * 60_000; // ignore repeat requests right after a finished run

export default async (req: Request) => {
  const store = getStore({ name: "acc-briefing", consistency: "strong" });
  const now = Date.now();
  let trigger = "manual";
  let retry = 0, startedAt = now;
  try {
    const body: any = await req.json();
    trigger = body?.trigger || trigger;
    if (Number.isInteger(body?.retry) && body.retry > 0) { retry = body.retry; startedAt = body.startedAt; }
  } catch { /* no body */ }

  const status: any = await store.get("status", { type: "json" });
  // A retry only continues the run that asked for it.
  if (retry && !(status?.state === "running" && status.startedAt === startedAt && status.retry === retry)) return;
  if (!retry && status?.state === "running" && now - status.startedAt < RUN_TIMEOUT_MS) return;
  if (!retry && status?.state === "done" && trigger !== "schedule" && now - (status.finishedAt || 0) < COOLDOWN_MS) return;

  await store.setJSON("status", { state: "running", startedAt, trigger });
  try {
    if (!hasAiKey()) {
      if (retry >= KEY_RETRY_DELAYS_MS.length) throw new Error("Netlify did not supply the AI key, so the earlier briefing was kept. Try again later.");
      console.warn(`no AI key on this request (retry ${retry}); asking again in ${KEY_RETRY_DELAYS_MS[retry] / 1000}s`);
      await new Promise((done) => setTimeout(done, KEY_RETRY_DELAYS_MS[retry]));
      await store.setJSON("status", { state: "running", startedAt, trigger, retry: retry + 1 });
      const res = await fetch(`${SITE_URL}/api/generate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trigger, retry: retry + 1, startedAt }),
      });
      if (!res.ok) throw new Error(`could not restart the run (HTTP ${res.status})`);
      return;
    }
    if (retry) console.log(`AI key arrived on retry ${retry}`);
    const briefing = await generateBriefing(now);
    // A rebuild whose summaries failed must not replace a good briefing from the same day.
    const current: any = await store.get("latest", { type: "json" });
    if (briefing.errors.analysis && current?.date === briefing.date && !current.errors?.analysis) {
      await store.setJSON("status", { state: "error", startedAt, finishedAt: Date.now(), trigger,
        error: "summaries could not be generated, so the earlier briefing from today was kept. Try again in a few minutes." });
      return;
    }
    await store.setJSON(`day/${briefing.date}`, briefing);
    await store.setJSON("latest", briefing);
    await store.setJSON("status", { state: "done", startedAt, finishedAt: Date.now(), trigger });
  } catch (e: any) {
    console.error("Briefing generation failed:", e);
    // Record the error instead of throwing, so Netlify doesn't auto-retry (each retry costs AI credits).
    await store.setJSON("status", { state: "error", startedAt, finishedAt: Date.now(), trigger, error: String(e?.message || e) });
  }
};

export const config: Config = { background: true, path: "/api/generate", method: "POST" };
