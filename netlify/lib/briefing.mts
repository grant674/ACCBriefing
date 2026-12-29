// Core ACC briefing engine: pull ACC sources directly, summarize with Claude, render email-safe HTML.
import Anthropic from "@anthropic-ai/sdk";

const EFILING_API = "https://efiling.azcc.gov/api";
const EDOCKET_WEB = "https://edocket.azcc.gov";
const AZCC = "https://azcc.gov";
const AZ_OFFSET_MS = -7 * 3600_000; // Arizona stays on MST (UTC-7) all year
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const UA = "Mozilla/5.0 (compatible; ACC-Daily-Briefing/2.0)";
const MODELS = [process.env.BRIEFING_MODEL, "claude-sonnet-5-5", "claude-sonnet-4-6", "claude-sonnet-4-5"].filter(Boolean) as string[];

// Branding. The logo is served from the site itself (public/pacheco-logo.png); an absolute URL
// keeps it visible when the briefing is pasted into Gmail.
const SITE_URL = (process.env.URL || "https://accbriefing.netlify.app").replace(/\/+$/, "");
export const BRAND = {
  name: "Pacheco",
  logoUrl: `${SITE_URL}/pacheco-logo.png`,
};

export const SOURCES = {
  recentDockets: `${EDOCKET_WEB}/recent-dockets`,
  todaysEvents: `${AZCC}/news/today's-events`,
  calendar: `${EDOCKET_WEB}/calendar`,
  newsReleases: `${AZCC}/news/home`,
};

// ── Time helpers (Arizona) ─────────────────────────────────
export const azDate = (ms: number) => new Date(ms + AZ_OFFSET_MS).toISOString().slice(0, 10);
// Holiday pause: set BRIEFING_PAUSE_UNTIL (Netlify env var) to the first day back, YYYY-MM-DD.
// Before that day (Arizona time) the morning build and the scheduled email both skip; manual sends still work.
export function pausedUntil(now = Date.now()): string | null {
  const v = String((globalThis as any).Netlify?.env?.get("BRIEFING_PAUSE_UNTIL") ?? process.env.BRIEFING_PAUSE_UNTIL ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && azDate(now) < v ? v : null;
}
const azStartOfDay = (ms: number) => Date.parse(`${azDate(ms)}T00:00:00-07:00`);
const fmt = (ms: number, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/Phoenix", ...o }).format(new Date(ms));
export const fmtLongDay = (ms: number) => fmt(ms, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
const fmtDayHeading = (ms: number) => fmt(ms, { weekday: "long", month: "long", day: "numeric" });
const fmtShort = (ms: number) => fmt(ms, { weekday: "short", month: "short", day: "numeric" });
const fmtTime = (ms: number) => fmt(ms, { hour: "numeric", minute: "2-digit" });
const parseAz = (s: string) => Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(s) ? s : `${s}-07:00`);
const fmtYmd = (ymd: string) => fmtShort(Date.parse(`${ymd}T12:00:00-07:00`));

// How far back dockets, press and releases go: 48 hours, except Mondays, which reach back to Friday's
// 6:00 AM build. No email goes out on weekends, so later Friday activity would otherwise never be emailed.
const isMondayAz = (ms: number) => fmt(ms, { weekday: "short" }) === "Mon";
export const windowStart = (now: number) => isMondayAz(now) ? azStartOfDay(now - 72 * HOUR) + 6 * HOUR : now - 48 * HOUR;
const windowLabel = (now: number) => isMondayAz(now) ? "since Friday" : "last 48 hours";

// ── Fetch helpers ──────────────────────────────────────────
async function getJSON(url: string, timeoutMs = 30_000): Promise<any> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}`);
  return res.json();
}
async function getText(url: string, timeoutMs = 30_000): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}`);
  return res.text();
}
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        try { await fn(item); } catch (e) { console.warn("item failed:", (e as Error).message); }
      }
    }),
  );
}
const clean = (s: unknown) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");
const decode = (s: string) =>
  s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&ndash;|&mdash;/g, "—").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const htmlToText = (html: string) =>
  decode(
    html.replace(/<(script|style|noscript|head|svg|nav|footer)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  ).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

// ── Source 1: Recent docket activity (eDocket feed) ────────
export async function collectDockets(now: number) {
  const cutoff = windowStart(now);
  const cutoffDay = azDate(cutoff);
  const rows: any[] = await getJSON(`${EFILING_API}/eDocket/GetRecentDockets`);
  const byId = new Map<number, any>();
  for (const r of rows) {
    // The feed stamps "Status Changed" rows in UTC but filings in Arizona time. Read as Arizona time,
    // status changes land 7 hours in the future and stay in the window 7 hours too long.
    const stamp = String(r.modifiedOnDateTime || "");
    const t = /^status changed$/i.test(clean(r.activityType)) && !/[zZ]$|[+-]\d\d:\d\d$/.test(stamp) ? Date.parse(`${stamp}Z`) : parseAz(stamp);
    if (!(t >= cutoff)) continue;
    let d = byId.get(r.details);
    if (!d) {
      d = { docketId: r.details, docketNumber: clean(r.docketNumber), company: clean(r.companyName), title: clean(r.description),
        activityTypes: new Set<string>(), lastActivity: 0, documents: [], newDocumentCount: 0 };
      byId.set(r.details, d);
    }
    d.activityTypes.add(clean(r.activityType));
    d.lastActivity = Math.max(d.lastActivity, t);
  }
  const dockets = [...byId.values()].sort((a, b) => b.lastActivity - a.lastActivity);

  await mapLimit(dockets, 6, async (d) => {
    const det = await getJSON(`${EFILING_API}/edocket/docket/${d.docketId}`, 45_000);
    d.docketType = clean(det.docketType?.value);
    d.caseType = clean(det.caseType?.descr);
    d.status = clean(det.docketStatus?.value);
    const docs = (det.documents || [])
      .filter((x: any) => typeof x.filedDate === "string" && x.filedDate.slice(0, 10) >= cutoffDay)
      .sort((a: any, b: any) => String(b.filedDate).localeCompare(String(a.filedDate)) || b.documentID - a.documentID);
    d.newDocumentCount = docs.length;
    d.documentKey = docs.map((x: any) => x.documentID).sort().join(",");
    d.documents = docs.slice(0, 12).map((x: any) => ({
      type: clean(x.description || x.documentDesc) || "Document",
      filedBy: clean(x.filedBy),
      filedFor: clean(x.filedFor),
      date: x.filedDate.slice(0, 10),
      url: `${EDOCKET_WEB}/search/document-search/item-detail/${x.documentID}`,
    }));
  });

  return groupJoint(dockets.map((d) => ({ ...d, activityTypes: [...d.activityTypes], url: `${EDOCKET_WEB}/search/docket-search/item-detail/${d.docketId}` })));
}

// A joint application has one docket per company, each carrying the same filings. Show it once.
export function groupJoint(dockets: any[]) {
  const groups = new Map<string, any>();
  for (const d of dockets) {
    const key = d.documentKey ? `${d.title.toLowerCase()}|${d.documentKey}` : `id:${d.docketId}`;
    const g = groups.get(key);
    if (g) g.related.push({ docketNumber: d.docketNumber, company: d.company, url: d.url });
    else groups.set(key, { ...d, related: [] });
  }
  return [...groups.values()];
}
// Docket numbers carry the year the case was opened, e.g. E-01345A-25-0105 → 2025.
export function openedYear(docketNumber: string, now: number) {
  const m = docketNumber.match(/-(\d{2})-\d{4}(?:-\d+)?$/);
  if (!m) return null;
  const y = 2000 + Number(m[1]);
  return y > Number(azDate(now).slice(0, 4)) ? y - 100 : y;
}

// ── Source 2: Events & hearings, today through +7 days ─────
export async function collectEvents(now: number) {
  const data = await getJSON(`${EFILING_API}/eDocket/GetDates/${azDate(now)}/${azDate(now + 7 * DAY)}/-1`);
  const from = azStartOfDay(now);
  const to = azStartOfDay(now + 8 * DAY);
  const byId = new Map<number, any>();
  for (const r of data.result || []) {
    let e = byId.get(r.EventID);
    if (!e) {
      // The calendar's Notes field is rich text (HTML from its editor): convert it to plain text.
      // "See Notes" / "Other" are placeholders the calendar uses when the real details are in the notes.
      const placeholder = (x: string) => !x || /^(see notes?|other|n\/?a|tbd|none)\.?$/i.test(x);
      const notes = (Array.isArray(r.Notes) ? r.Notes : [r.Notes]).map((n: unknown) => clean(htmlToText(String(n ?? "")))).filter((x: string) => !placeholder(x));
      const place = [clean(r.Location), clean(r.City)].filter((x) => !placeholder(x));
      e = { eventId: r.EventID, type: clean(r.EventType), subject: clean(r.Subject), start: Number(r.Start), end: Number(r.End),
        location: place.join(", "), notes: clean(notes.join(" ").replace(/\(?\bsee notes?\b\)?\.?/gi, " ")), hasNotice: !!clean(r.NoticeFileName),
        dockets: [] as any[], companies: [] as string[] };
      byId.set(r.EventID, e);
    }
    const num = clean(r.DocketNumber);
    if (num && !e.dockets.some((x: any) => x.number === num))
      e.dockets.push({ number: num, url: r.DocketID ? `${EDOCKET_WEB}/search/docket-search/item-detail/${r.DocketID}` : SOURCES.calendar });
    const co = clean(r.CompanyName);
    if (co && !e.companies.includes(co)) e.companies.push(co);
  }
  return [...byId.values()].filter((e) => e.start >= from && e.start < to).sort((a, b) => a.start - b.start);
}

// ── Source 3: ACC news releases ────────────────────────────
export async function collectReleases(now: number) {
  const cutoffDay = azDate(windowStart(now));
  const html = await getText(SOURCES.newsReleases);
  const found = new Map<string, { url: string; date: string; title: string }>();
  const re = /<a\b[^>]*href="((?:https?:\/\/(?:www\.)?azcc\.gov)?\/news\/home\/(\d{4})\/(\d{2})\/(\d{2})\/[^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(re)) {
    const url = (m[1].startsWith("http") ? m[1] : AZCC + m[1]).replace(/^http:/, "https:");
    // Strip screen-reader prefixes like "Read Article:" that azcc.gov puts inside the link text
    const title = clean(decode(m[5].replace(/<[^>]+>/g, " "))).replace(/^read (?:article|more)\s*:\s*/i, "");
    const prev = found.get(url);
    if (!prev || (title.length > prev.title.length && !/^read (?:more|article)$/i.test(title)))
      found.set(url, { url, date: `${m[2]}-${m[3]}-${m[4]}`, title: /^read (?:more|article)$/i.test(title) ? prev?.title || "" : title });
  }
  const all = [...found.values()].filter((r) => r.title).sort((a, b) => b.date.localeCompare(a.date));
  const recent = all.filter((r) => r.date >= cutoffDay);
  await mapLimit(recent, 4, async (r: any) => {
    const text = htmlToText(await getText(r.url));
    const at = text.indexOf(r.title.slice(0, 40));
    r.excerpt = text.slice(at > -1 ? at : 0, (at > -1 ? at : 0) + 6000);
  });
  return { recent, latest: all[0] || null };
}

// ── Claude helpers ─────────────────────────────────────────
async function createMessage(client: Anthropic, params: any) {
  let lastErr: unknown;
  for (const model of MODELS) {
    try {
      return await client.messages.create({ ...params, model });
    } catch (e: any) {
      lastErr = e;
      const msg = String(e?.message || e);
      if (e?.status === 404 || /model/i.test(msg)) { console.warn(`Model ${model} unavailable, trying next:`, msg); continue; }
      throw e;
    }
  }
  throw lastErr;
}
const textOf = (msg: any) => msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
function parseJSONFrom(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  if (start < 0 || end < start) throw new Error("No JSON found in model output");
  return JSON.parse(body.slice(start, end + 1));
}
const normUrl = (u: string) => u.trim().replace(/^https?:\/\/(www\.)?/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

// ── Local news via web search (links verified against actual search results) ──
// Outlets searched by name every day, one search each, so a failure at one can't affect the others.
// azcentral.com blocks the search tool, so Republic stories are looked up by name on sites that republish them.
type Outlet = { name: string; domain?: string; path?: string };
export const OUTLETS: Outlet[] = [
  { name: "ABC15", domain: "abc15.com" },
  { name: "Arizona's Family", domain: "azfamily.com" },
  { name: "Arizona Republic" },
  { name: "KJZZ", domain: "kjzz.org" },
  { name: "FOX 10 Phoenix", domain: "fox10phoenix.com" },
  { name: "Phoenix New Times", domain: "phoenixnewtimes.com" },
  { name: "Phoenix Business Journal", domain: "bizjournals.com", path: "/phoenix/" },
];
export async function searchNews(client: Anthropic, now: number) {
  const runs: any[] = [undefined, ...OUTLETS].map((outlet) => ({ outlet }));
  await mapLimit(runs, 4, async (run: any) => {
    try { run.result = await searchNewsOnce(client, now, run.outlet); }
    catch (e) { run.error = e; console.warn(`news search failed (${run.outlet?.name || "general"}):`, (e as Error)?.message || e); }
  });
  if (runs.every((x) => x.error)) throw runs[0].error;
  // Results but no articles anywhere is usually a misfire, so the general search gets one more try.
  if (runs.every((x) => !x.result?.debug.proposed) && runs.some((x) => x.result?.debug.resultsSeen)) {
    try { runs.push({ result: await searchNewsOnce(client, now), retry: true }); }
    catch (e) { console.warn("news search retry failed:", (e as Error)?.message || e); }
  }
  // Outlet searches first, so their copy wins when the general search found the same page.
  const items: any[] = [];
  for (const run of [...runs.filter((x) => x.outlet), ...runs.filter((x) => !x.outlet)])
    for (const it of run.result?.items || [])
      if (!items.some((o) => normUrl(o.url) === normUrl(it.url))) items.push(it);
  const sum = (k: string) => runs.reduce((n, x) => n + (x.result?.debug[k] || 0), 0);
  const debug: any = {
    searches: sum("searches"), resultsSeen: sum("resultsSeen"), proposed: sum("proposed"),
    dropped: runs.flatMap((x) => x.result?.debug.dropped || []),
    outlets: runs.map((x) => ({ name: x.outlet?.name || (x.retry ? "general (retry)" : "general"), found: x.result?.items.length ?? 0,
      resultsSeen: x.result?.debug.resultsSeen ?? 0, searchErrors: x.result?.debug.searchErrors, parseError: x.result?.debug.parseError,
      error: x.error ? String(x.error?.message || x.error).slice(0, 200) : undefined })),
  };
  return { items, debug };
}
async function searchNewsOnce(client: Anthropic, now: number, outlet?: Outlet) {
  const where = !outlet
    ? "Favor Arizona outlets such as AZPM, Arizona Capitol Times, Arizona Mirror, Axios Phoenix, Cronkite News, and KAWC. Run several searches."
    : outlet.domain
      ? `Search only ${outlet.name} (${outlet.domain}). Run two searches: the Arizona Corporation Commission by name, then utility rates and energy projects.`
      : `Look only for ${outlet.name} reporting. Its own site can't be searched, so search for "${outlet.name}" with the Corporation Commission and include only articles, on any site, that carry an ${outlet.name} byline or credit.`;
  const cutoffDay = azDate(windowStart(now));
  const msg = await createMessage(client, {
    max_tokens: 4000,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: outlet ? 2 : 6, ...(outlet?.domain ? { allowed_domains: [outlet.domain] } : {}),
      user_location: { type: "approximate", city: "Phoenix", region: "Arizona", country: "US", timezone: "America/Phoenix" } }],
    messages: [{
      role: "user",
      content: `Today is ${fmtLongDay(now)} (Arizona time). Search the web for news articles published on or after ${cutoffDay} about the Arizona Corporation Commission (ACC): its commissioners and votes, utility rate cases and filings (APS, TEP, UNS, Southwest Gas, water utilities, co-ops), power plant and line siting, securities enforcement, or the corporations division. ${where}

Return ONLY a JSON array (no prose) of up to 8 articles, each:
{"title": "...", "publication": "...", "date": "YYYY-MM-DD", "url": "...", "summary": "2-3 plain-language sentences: what happened, who is involved, and why it matters to people who follow the ACC"}
Rules: search for several different ACC topics, not just the biggest story. If outlets cover the same story, include them all; duplicates are removed in a later step. Copy each url exactly as it appears in your search results. Include only articles you can date on or after ${cutoffDay}. Skip anything that is not substantially about the ACC. Summaries go straight to clients: report the news only, with no comments about the source, the search, or how a date was determined. If nothing qualifies, return [].`,
    }],
  });
  const seen = new Map<string, any>();
  for (const b of msg.content as any[])
    if (b.type === "web_search_tool_result" && Array.isArray(b.content))
      for (const r of b.content) if (r?.url) seen.set(normUrl(r.url), r);
  const debug: any = {
    searches: (msg.content as any[]).filter((b) => b.type === "server_tool_use").length,
    searchErrors: (msg.content as any[]).filter((b) => b.type === "web_search_tool_result" && !Array.isArray(b.content)).map((b) => b.content?.error_code || "error"),
    resultsSeen: seen.size,
    proposed: 0,
    dropped: [] as any[],
  };
  let items: any[] = [];
  try { items = parseJSONFrom(textOf(msg)); } catch { debug.parseError = textOf(msg).slice(0, 300); items = []; }
  if (!Array.isArray(items)) items = [];
  debug.proposed = items.length;
  const out: any[] = [];
  for (const it of items) {
    const hit = it?.url ? seen.get(normUrl(it.url)) : null;
    const reason = !hit ? "url not in search results"
      : outlet?.path && !hit.url.includes(outlet.path) ? "another edition"
      : !/^\d{4}-\d{2}-\d{2}$/.test(it.date || "") ? "no date"
      : it.date < cutoffDay ? `older than ${cutoffDay}`
      : !clean(it.summary) ? "no summary"
      : out.some((o) => normUrl(o.url) === normUrl(hit.url)) ? "duplicate" : null;
    if (reason) { debug.dropped.push({ title: clean(it?.title).slice(0, 120), url: it?.url, date: it?.date, reason }); continue; }
    out.push({ title: clean(it.title) || clean(hit.title), publication: outlet?.domain ? outlet.name : clean(it.publication), date: it.date, url: hit.url, summary: clean(it.summary) });
  }
  return { items: out, debug };
}

// ── One entry per news story ───────────────────────────────
const titleWords = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(" ").filter((w) => w.length > 3));
function sameTitle(a: string, b: string) {
  const x = titleWords(a), y = titleWords(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared >= 3 && shared / Math.min(x.size, y.size) >= 0.6;
}
const dedupeByTitle = (news: any[]) => news.filter((n, i) => !news.slice(0, i).some((m) => sameTitle(m.title, n.title)));
const GROUP_TOOL = {
  name: "submit_stories",
  description: "Submit the articles grouped by underlying story.",
  input_schema: {
    type: "object",
    properties: {
      stories: {
        type: "array",
        items: {
          type: "object",
          properties: {
            articles: { type: "array", items: { type: "integer" }, description: "ids of every article about this story" },
            best: { type: "integer", description: "id of the one article to keep" },
            restatesRelease: { type: "boolean", description: "true if the kept article adds nothing beyond one of the ACC press releases" },
          },
          required: ["articles", "best", "restatesRelease"],
        },
      },
    },
    required: ["stories"],
  },
};
// Group articles by the story they cover and keep the best source for each. Articles the model leaves
// out are kept, so a slip can't silently lose a story; if the check fails, near-identical titles are removed.
export async function dedupeNews(client: Anthropic, news: any[], releases: any[]) {
  if (!news.length || news.length + releases.length < 2) return news;
  try {
    const msg = await createMessage(client, {
      max_tokens: 2000,
      tools: [GROUP_TOOL],
      tool_choice: { type: "tool", name: GROUP_TOOL.name },
      messages: [{
        role: "user",
        content: `These articles are candidates for one day's Arizona Corporation Commission news briefing. Group them by underlying story so the reader never sees the same story twice.

Articles: ${JSON.stringify(news.map((n, id) => ({ id, publication: n.publication, date: n.date, title: n.title, summary: n.summary, url: n.url })))}
ACC press releases shown separately: ${JSON.stringify(releases.map((x) => ({ title: x.title, text: String(x.excerpt || "").slice(0, 800) })))}

Same story: the same case, decision or dispute, even with a different angle, headline or outlet, and including the request, response and reaction in one ongoing dispute. Different story: a separate case, company or decision. Two unrelated developments involving the same utility are different stories.
For each story pick the best article: original reporting over aggregators, rewrites and stock-news feeds; then ${OUTLETS.map((o) => o.name).join(", ")}; then other Arizona outlets; then the most recent and complete. Put every article id in exactly one story.`,
      }],
    });
    const call = (msg.content as any[]).find((b) => b.type === "tool_use" && b.name === GROUP_TOOL.name);
    if (!Array.isArray(call?.input?.stories)) throw new Error("no stories returned");
    const seen = new Set<number>(), keep = new Set<number>();
    for (const st of call.input.stories) {
      const ids = (st.articles || []).filter((i: any) => Number.isInteger(i) && news[i] && !seen.has(i));
      if (!ids.length) continue;
      ids.forEach((i: number) => seen.add(i));
      if (!(st.restatesRelease && releases.length)) keep.add(ids.includes(st.best) ? st.best : ids[0]);
    }
    return news.filter((_, i) => keep.has(i) || !seen.has(i));
  } catch (e) {
    console.warn("news grouping failed, using title match:", (e as Error)?.message || e);
    return dedupeByTitle(news);
  }
}

// ── Plain-language analysis of the collected ACC data ──────
async function analyze(client: Anthropic, now: number, data: { dockets: any[]; events: any[]; releases: any[]; news: any[] }) {
  const payload = {
    today: fmtLongDay(now),
    events: data.events.map((e) => ({ eventId: e.eventId, when: `${fmtShort(e.start)} ${fmtTime(e.start)}`, type: e.type, subject: e.subject,
      dockets: e.dockets.map((d: any) => d.number), companies: e.companies, location: e.location, notes: (e.notes || "").slice(0, 300) })),
    dockets: data.dockets.map((d) => ({ docketId: d.docketId, docketNumber: d.docketNumber, company: d.company, matter: d.title.slice(0, 600),
      docketType: d.docketType, caseType: d.caseType, status: d.status, activity: d.activityTypes, caseOpened: openedYear(d.docketNumber, now),
      alsoFiledIn: (d.related || []).map((x: any) => `${x.docketNumber} (${x.company})`), newDocumentCount: d.newDocumentCount,
      newDocuments: d.documents.map((x: any) => `${x.date}: ${x.type}${x.filedBy ? ` — filed by ${x.filedBy}` : ""}${x.filedFor ? ` for ${x.filedFor}` : ""}`) })),
    newsReleases: data.releases.map((r) => ({ url: r.url, date: r.date, title: r.title, text: r.excerpt })),
    pressCoverage: data.news.map((n) => ({ publication: n.publication, date: n.date, title: n.title, summary: n.summary })),
  };
  const msg = await createMessage(client, {
    max_tokens: 12000,
    // A forced tool call guarantees well-formed JSON (free-text JSON occasionally came back malformed).
    tools: [SUBMIT_TOOL],
    tool_choice: { type: "tool", name: SUBMIT_TOOL.name },
    system: `You are a senior public affairs analyst who covers the Arizona Corporation Commission (ACC) for an Arizona government relations firm. You turn raw regulatory records into a plain-language morning briefing for readers who know Arizona policy but are not lawyers. Explain what each item means and why it matters (for ratepayers, utilities, developers, investors) instead of restating titles. Briefly define unavoidable jargon (e.g. CEC, fair value, rate case, procedural conference). Use only the facts provided plus general knowledge of how ACC proceedings work; never invent outcomes, votes, numbers, or filing contents. When a record only says a document was filed, describe what that type of filing usually signals at that stage, and say so carefully.`,
    messages: [{
      role: "user",
      content: `Here is the ACC data collected this morning (dockets and press coverage: ${windowLabel(now)}; events: today through the next 7 days; news releases: ${windowLabel(now)}):

${JSON.stringify(payload)}

Call the submit_briefing tool with this content:
{
  "subject": "Email subject line, e.g. 'ACC Daily Briefing — Mon, Oct 19: <the most notable item>'",
  "atAGlance": ["2-4 one-sentence takeaways a busy reader needs most today, each about a different matter"],
  "events": [{"eventId": <number>, "summary": "1-2 sentences: what the hearing or meeting is about, who is involved, what is being decided, why it matters"}],
  "dockets": [{"docketId": <number>, "summary": "2-3 sentences. Sentence 1: what was filed or changed in this window, from newDocuments or activity. Then brief background: what the case is about, its stage, what the outcome could mean. Never word older background as if it just happened"}],
  "releases": [{"url": "<url exactly as given>", "summary": "2-3 sentences: action taken, who is affected, practical impact"}]
}
Check every takeaway and docket summary against pressCoverage and newsReleases before you submit. A docket status such as "Open Meeting Pending" can lag behind events: if coverage reports that the Commission has already voted or acted, say so, attribute it to the outlet, and do not describe the case as awaiting that vote. Without coverage or a filing that confirms it, report such a status only as what the docket lists; never state or imply that a vote, hearing or decision is still to come, because it may already have happened.
Include a summary for every event and every news release given. For dockets, choose the 12 most significant (rate cases, siting cases, securities actions, rulemakings, and large utilities first) and summarize those; the rest are listed automatically. Return [] for any empty section.`,
    }],
  });
  if (msg.stop_reason === "max_tokens") throw new Error("analysis output hit the token limit");
  const call = (msg.content as any[]).find((b) => b.type === "tool_use" && b.name === SUBMIT_TOOL.name);
  if (!call?.input || typeof call.input !== "object") throw new Error(`no submit_briefing call (stop_reason: ${msg.stop_reason})`);
  return call.input;
}

const summaryList = (idKey: string, idType: "integer" | "string") => ({
  type: "array",
  items: { type: "object", properties: { [idKey]: { type: idType }, summary: { type: "string" } }, required: [idKey, "summary"] },
});
const SUBMIT_TOOL = {
  name: "submit_briefing",
  description: "Submit the finished plain-language briefing content.",
  input_schema: {
    type: "object",
    properties: {
      subject: { type: "string", description: "Email subject line" },
      atAGlance: { type: "array", items: { type: "string" }, description: "2-4 one-sentence takeaways" },
      events: summaryList("eventId", "integer"),
      dockets: summaryList("docketId", "integer"),
      releases: summaryList("url", "string"),
    },
    required: ["subject", "atAGlance", "events", "dockets", "releases"],
  },
};

// ── HTML rendering (inline styles so it pastes cleanly into Gmail) ──
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Palette: the logo's near-black olive on white, with a copper-patina green for links. The logo's
// orange dot is the only orange on the page. Email clients without Public Sans fall back to Helvetica/Arial.
const C = { ink: "#302c1e", muted: "#62645c", rule: "#d5d8d2", link: "#17605a" };
const FONT = `'Public Sans',Helvetica,Arial,sans-serif`;
const S = {
  wrap: `font-family:${FONT};color:${C.ink};max-width:680px;line-height:1.55;font-size:15px;`,
  h1: `font-size:30px;line-height:1.15;margin:22px 0 0;font-weight:bold;letter-spacing:-.015em;color:${C.ink};`,
  date: `font-size:17px;margin:4px 0 0;color:${C.ink};`,
  meta: `font-size:13px;color:${C.muted};margin:6px 0 0;`,
  h2: `font-size:21px;line-height:1.25;font-weight:bold;letter-spacing:-.01em;color:${C.ink};border-top:3px solid ${C.ink};padding-top:12px;margin:38px 0 14px;`,
  h2note: `font-size:13px;font-weight:normal;letter-spacing:0;color:${C.muted};`,
  h3: `font-size:15px;font-weight:bold;color:${C.ink};border-top:1px solid ${C.rule};padding-top:10px;margin:18px 0 10px;`,
  item: `margin:0 0 22px;`,
  title: `font-size:16px;line-height:1.35;font-weight:bold;`,
  label: `font-size:13px;color:${C.muted};`,
  a: `color:${C.link};text-decoration:underline;`,
  small: `font-size:13px;line-height:1.6;color:${C.muted};margin:5px 0 0;`,
  glance: `font-size:17px;line-height:1.5;margin:0 0 14px;`,
  empty: `color:${C.muted};margin:0 0 10px;`,
};
const heading = (text: string, note = "") =>
  `<p class="acc-h2" style="${S.h2}">${esc(text)}${note ? ` <span style="${S.h2note}">&nbsp;${esc(note)}</span>` : ""}</p>`;
const link = (href: string, text: string) => `<a href="${esc(href)}" style="${S.a}">${esc(text)}</a>`;
// Plain text with any web addresses turned into links (e.g. a project website or Teams link in event notes).
const linkify = (text: string) =>
  text.split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) => {
    if (i % 2 === 0) return esc(part);
    const url = part.replace(/[.,;:)\]]+$/, ""), tail = part.slice(url.length);
    const shown = url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
    return link(url, shown.length > 48 ? `${shown.split("/")[0]}/…` : shown) + esc(tail);
  }).join("");

export function renderHtml(now: number, d: any, a: any, notes: string[]) {
  const evSum = new Map((a.events || []).map((x: any) => [Number(x.eventId), clean(x.summary)]));
  const dkSum = new Map((a.dockets || []).map((x: any) => [Number(x.docketId), clean(x.summary)]));
  const rlSum = new Map((a.releases || []).map((x: any) => [normUrl(String(x.url || "")), clean(x.summary)]));
  const cutoff = windowStart(now);
  const out: string[] = [];
  out.push(`<div style="${S.wrap}">`);
  out.push(`<img src="${esc(BRAND.logoUrl)}" alt="${esc(BRAND.name)}" height="30" style="height:30px;width:auto;display:block;border:0;">`);
  out.push(`<p style="${S.h1}">ACC Daily Briefing</p>`);
  out.push(`<p style="${S.date}">${esc(fmtLongDay(now))}</p>`);
  out.push(`<p style="${S.meta}">Arizona Corporation Commission filings since ${esc(fmtShort(cutoff))}, ${esc(fmtTime(cutoff))}, and hearings through ${esc(fmtShort(now + 7 * DAY))}.</p>`);

  if ((a.atAGlance || []).length) {
    out.push(heading("At a glance"));
    for (const g of a.atAGlance) out.push(`<p class="acc-glance" style="${S.glance}">${esc(g)}</p>`);
  }

  // News (press coverage): directly under At a glance
  out.push(heading("In the news", windowLabel(now)));
  if (!d.news.length) out.push(`<p style="${S.empty}">${d.newsError ? "The news search was unavailable this morning." : `No qualifying ACC news coverage found ${isMondayAz(now) ? "since Friday" : "in the last 48 hours"}.`}</p>`);
  for (const n of d.news) {
    out.push(`<div class="acc-item" style="${S.item}"><span style="${S.title}">${link(n.url, n.title)}</span>`
      + `<br><span style="${S.label}">${esc([n.publication, fmtYmd(n.date)].filter(Boolean).join(", "))}</span>`
      + `<br>${esc(n.summary)}<p style="${S.small}">${link(n.url, `Read the full article${n.publication ? ` at ${n.publication}` : ""}`)}</p></div>`);
  }

  // ACC press releases (azcc.gov): second half of In the news
  out.push(`<p class="acc-h3" style="${S.h3}">ACC press releases <span style="${S.h2note}">&nbsp;${windowLabel(now)}</span></p>`);
  if (!d.releases.length) {
    out.push(`<p style="${S.empty}">${d.releasesError ? "The ACC news page could not be reached this morning." : `No new releases ${isMondayAz(now) ? "since Friday" : "in the last 48 hours"}.`}`
      + (d.latestRelease ? ` Most recent: ${link(d.latestRelease.url, d.latestRelease.title)} (${esc(fmtYmd(d.latestRelease.date))}).` : "") + `</p>`);
  }
  for (const r of d.releases) {
    const summary = rlSum.get(normUrl(r.url));
    out.push(`<div class="acc-item" style="${S.item}"><span style="${S.title}">${link(r.url, r.title)}</span>`
      + `<br><span style="${S.label}">${esc(fmtYmd(r.date))}</span>${summary ? `<br>${esc(summary)}` : ""}<p style="${S.small}">${link(r.url, "Read the full release at azcc.gov")}</p></div>`);
  }

  // Events: time in its own column, like a hearing calendar
  out.push(heading("Events and hearings", "next 7 days"));
  if (!d.events.length) out.push(`<p style="${S.empty}">${d.eventsError ? "The ACC calendar could not be reached this morning." : "No events scheduled."} ${link(SOURCES.calendar, "Open the ACC calendar")}</p>`);
  let day = "";
  for (const e of d.events) {
    const dh = fmtDayHeading(e.start);
    if (dh !== day) { day = dh; out.push(`<p class="acc-h3" style="${S.h3}">${esc(dh)}</p>`); }
    const dockets = e.dockets.map((x: any) => link(x.url, x.number)).join(", ");
    const summary = evSum.get(Number(e.eventId));
    const details = [e.location && esc(e.location), dockets && `${e.dockets.length > 1 ? "Dockets" : "Docket"} ${dockets}`,
      e.notes && linkify(e.notes.length > 400 ? e.notes.slice(0, 397) + "…" : e.notes)].filter(Boolean).join("<br>");
    out.push(`<table class="acc-item" role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 18px;font-family:${FONT};color:${C.ink};font-size:15px;line-height:1.55;"><tr>`
      + `<td width="82" style="width:82px;vertical-align:top;padding:0 10px 0 0;white-space:nowrap;">${esc(fmtTime(e.start))}</td>`
      + `<td style="vertical-align:top;padding:0;"><span style="${S.title}">${esc(e.type)}${e.companies.length ? `: ${esc(e.companies.join(", "))}` : ""}</span>`
      + (summary ? `<br>${esc(summary)}` : e.subject ? `<br>${esc(e.subject)}` : "")
      + (details ? `<p style="${S.small}">${details}</p>` : "") + `</td></tr></table>`);
  }

  // Dockets
  out.push(heading("Docket activity", `since ${fmtShort(cutoff)}, ${fmtTime(cutoff)}`));
  if (!d.dockets.length) out.push(`<p style="${S.empty}">${d.docketsError ? "eDocket could not be reached this morning." : `No docket activity ${isMondayAz(now) ? "since Friday" : "in the last 48 hours"}.`} ${link(SOURCES.recentDockets, "Open eDocket")}</p>`);
  const featured = d.dockets.filter((x: any) => dkSum.has(Number(x.docketId)));
  const rest = d.dockets.filter((x: any) => !dkSum.has(Number(x.docketId)));
  const docList = (x: any, max: number) => {
    if (!x.documents.length) return "";
    const items = x.documents.slice(0, max).map((doc: any) =>
      `${link(doc.url, doc.type)}${doc.filedBy ? `, ${esc(doc.filedBy)}` : ""}${doc.filedFor ? ` for ${esc(doc.filedFor)}` : ""} (${esc(fmtYmd(doc.date))})`);
    if (x.newDocumentCount > max) items.push(link(x.url, `${x.newDocumentCount - max} more on eDocket`));
    return `<p style="${S.small}">${items.join("<br>")}</p>`;
  };
  // What put the docket on today's list, plus how old the case is, so new activity in an old case reads as such.
  const whatsNew = (x: any) => {
    const n = x.newDocumentCount || 0;
    const news = n ? `${n} new filing${n === 1 ? "" : "s"}` : x.activityTypes.includes("Status Changed") ? "Status changed, no new filings" : x.activityTypes.join(", ");
    const year = openedYear(x.docketNumber, now);
    return `<strong style="color:${C.ink};">${esc(news)}, ${n > 1 ? "latest " : ""}${esc(fmtShort(x.lastActivity))}</strong>${year ? ` &nbsp;Case opened ${year}` : ""}`;
  };
  const alsoIn = (x: any) => !x.related?.length ? "" :
    `<p style="${S.small}">Same filings in ${x.related.length} related docket${x.related.length === 1 ? "" : "s"}: ${x.related.map((o: any) => `${esc(o.company)} (${link(o.url, o.docketNumber)})`).join("; ")}</p>`;
  for (const x of featured) {
    const kind = [x.docketType, x.caseType].filter(Boolean).join(", ");
    out.push(`<div class="acc-item" style="${S.item}"><span style="${S.title}">${esc(x.company)}</span>`
      + `<br><span style="${S.label}">${link(x.url, x.docketNumber)}${kind ? ` &nbsp;${esc(kind)}` : ""}<br>${whatsNew(x)}</span>`
      + `<br>${esc(dkSum.get(Number(x.docketId)))}${docList(x, 6)}${alsoIn(x)}</div>`);
  }
  if (rest.length) {
    out.push(`<p class="acc-h3" style="${S.h3}">Other docket activity (${rest.length})</p>`);
    for (const x of rest) {
      out.push(`<div class="acc-item" style="margin:0 0 16px;font-size:14px;"><strong>${esc(x.company)}</strong> &nbsp;${link(x.url, x.docketNumber)}`
        + `<br><span style="${S.label}">${whatsNew(x)}<br>${esc(x.title.length > 160 ? x.title.slice(0, 157) + "…" : x.title)}</span>${docList(x, 3)}${alsoIn(x)}</div>`);
    }
  }

  out.push(`<div class="acc-brand-note" style="border-top:1px solid ${C.rule};margin:34px 0 0;padding-top:12px;">`);
  out.push(`<p style="${S.small}">Sources: ${link(SOURCES.recentDockets, "recent dockets")}, ${link(SOURCES.todaysEvents, "today's events")}, ${link(SOURCES.calendar, "ACC calendar")}, ${link(SOURCES.newsReleases, "ACC press releases")}. Other press coverage comes from a web search.</p>`);
  if (notes.length) out.push(`<p style="${S.small}">Notes: ${esc(notes.join(" "))}</p>`);
  out.push(`<p style="${S.small}">Prepared by <strong style="color:${C.ink};">${esc(BRAND.name)}</strong> on ${esc(fmtLongDay(now))} at ${esc(fmtTime(now))} Arizona time. `
    + `Summaries are AI-assisted; confirm details in the linked filings.</p></div>`);
  out.push(`</div>`);
  return out.join("\n");
}

// ── Orchestration ──────────────────────────────────────────
export async function generateBriefing(now = Date.now()) {
  const client = new Anthropic(); // Netlify AI Gateway injects ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL
  const notes: string[] = [];
  const [dk, ev, rl, nw] = await Promise.allSettled([collectDockets(now), collectEvents(now), collectReleases(now), searchNews(client, now)]);
  const err = (r: PromiseSettledResult<any>, label: string) => {
    if (r.status === "rejected") { console.error(`${label} failed:`, r.reason); return String((r.reason as Error)?.message || r.reason); }
    return null;
  };
  const d: any = {
    dockets: dk.status === "fulfilled" ? dk.value : [], docketsError: err(dk, "dockets"),
    events: ev.status === "fulfilled" ? ev.value : [], eventsError: err(ev, "events"),
    releases: rl.status === "fulfilled" ? rl.value.recent : [], latestRelease: rl.status === "fulfilled" ? rl.value.latest : null, releasesError: err(rl, "releases"),
    news: nw.status === "fulfilled" ? nw.value.items : [], newsDebug: nw.status === "fulfilled" ? nw.value.debug : null, newsError: err(nw, "news"),
  };

  const found = d.news.length;
  d.news = await dedupeNews(client, d.news, d.releases);
  if (d.newsDebug) d.newsDebug.duplicatesRemoved = found - d.news.length;

  let a: any = {};
  let analysisError: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      a = await analyze(client, now, d);
      analysisError = null;
      break;
    } catch (e) {
      analysisError = String((e as Error)?.message || e);
      console.error(`analysis attempt ${attempt} failed:`, e);
    }
  }
  if (analysisError) notes.push("Plain-language summaries could not be generated this run; the items below are listed directly from ACC records.");
  const subject = clean(a.subject) || `ACC Daily Briefing — ${fmtShort(now)}`;
  return {
    date: azDate(now),
    generatedAt: now,
    subject,
    html: renderHtml(now, d, a, notes),
    stats: { dockets: d.dockets.length, events: d.events.length, releases: d.releases.length, news: d.news.length },
    diagnostics: { news: d.newsDebug },
    errors: { dockets: d.docketsError, events: d.eventsError, releases: d.releasesError, news: d.newsError, analysis: analysisError },
  };
}
