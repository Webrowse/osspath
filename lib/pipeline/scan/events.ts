import type { ScanResult, Candidate, ScanContext } from "@/lib/pipeline/types"
import type { ScanLog } from "@/lib/admin/types"

/**
 * Events scanner core - Category 1 (structured). No DeepSeek.
 *
 * Two structured, community-maintained feeds:
 *   - The Rust Community Calendar (iCalendar). It is the calendar This Week in
 *     Rust's "Upcoming Events" section is built from: meetups, workshops and
 *     conferences, each with a start/end date, a location and a link.
 *   - confs.tech's open conference dataset (JSON on GitHub), Rust topic, this
 *     year and next. It carries clean city/country/online fields for the
 *     conferences that matter most.
 *
 * Both are structured, so extraction is deterministic: dates come from the data,
 * never from a model's reading of a headline. That is the reason the previous
 * design (HN headline search + DeepSeek) is gone - it hardcoded "RustConf 2025"
 * queries, matched blog posts about past conferences, and produced events with
 * no date to expire on. Every event here carries `expiresAt` (the day after it
 * ends), so the pipeline's expiry sweep removes it once it is over.
 *
 * Volume is bounded by a horizon: meetups within MEETUP_HORIZON_DAYS,
 * conferences within CONFERENCE_HORIZON_DAYS (they are announced far ahead and
 * are what readers plan around).
 */

const CALENDAR_ICS =
  "https://calendar.google.com/calendar/ical/apd9vmbc22egenmtu5l6c5jbfc%40group.calendar.google.com/public/basic.ics"
const CONFS_TECH = (year: number) =>
  `https://raw.githubusercontent.com/tech-conferences/conference-data/main/conferences/${year}/rust.json`

const MEETUP_HORIZON_DAYS = 60
const CONFERENCE_HORIZON_DAYS = 365
const UA = { "User-Agent": "osspath.com/scanner" }
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

export type EventKind = "Conference" | "Workshop" | "Meetup"

export type RawEvent = {
  title: string
  start: string // YYYY-MM-DD
  end: string   // YYYY-MM-DD, inclusive
  location: string
  online: boolean
  href: string
  allDay: boolean
  source: "calendar" | "confs-tech"
}

// ── iCalendar parsing ────────────────────────────────────────────────────────

function icsUnescape(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1")
}

function icsDate(value: string): string | null {
  const m = value.match(/(\d{4})(\d{2})(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** First event-page link in a calendar description (HTML or plain text). */
export function pickEventLink(description: string): string | null {
  const urls = [...description.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].map((m) => m[0].replace(/[.,;]+$/, ""))
  if (urls.length === 0) return null
  const eventLike = urls.find((u) => /meetup\.com\/[^/]+\/events\/|lu\.ma\/|luma\.com\/|eventbrite\.|guild\.host\/events|tito\.io|pretix\.eu/i.test(u))
  if (eventLike) return eventLike
  // Skip links that point at a person or a chat room rather than the event.
  return urls.find((u) => !/github\.com\/[^/]+\/?$|matrix\.to|twitter\.com|x\.com\/|linkedin\.com\/in\//i.test(u)) ?? null
}

/** Parse VEVENTs out of an .ics body. Recurring (RRULE) masters are skipped. */
export function parseIcs(ics: string): RawEvent[] {
  const unfolded = ics.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "")
  const out: RawEvent[] = []
  for (const block of unfolded.split("BEGIN:VEVENT").slice(1)) {
    const body = block.split("END:VEVENT")[0]
    if (/^RRULE[:;]/m.test(body) || /^STATUS:CANCELLED/m.test(body)) continue
    const field = (name: string): { params: string; value: string } | null => {
      const m = body.match(new RegExp(`^${name}((?:;[^:\\n]*)?):(.*)$`, "m"))
      return m ? { params: m[1], value: m[2] } : null
    }
    const dtStart = field("DTSTART")
    const summary = field("SUMMARY")
    if (!dtStart || !summary) continue
    const start = icsDate(dtStart.value)
    if (!start) continue
    const allDay = /VALUE=DATE(?!-)/.test(dtStart.params)
    const dtEnd = field("DTEND")
    let end = dtEnd ? icsDate(dtEnd.value) ?? start : start
    // An all-day DTEND is exclusive (RFC 5545 §3.6.1); make it inclusive.
    if (allDay && dtEnd && end > start) end = addDays(end, -1)

    const title = icsUnescape(summary.value).trim()
    const location = icsUnescape(field("LOCATION")?.value ?? "").trim()
    const description = icsUnescape(field("DESCRIPTION")?.value ?? "")
    const href = pickEventLink(description)
    if (!href) continue
    out.push({
      title, start, end, location, href, allDay, source: "calendar",
      online: /\bonline\b|\bvirtual\b|\bremote\b/i.test(`${title} ${location}`),
    })
  }
  return out
}

// ── confs.tech ───────────────────────────────────────────────────────────────

type ConfsTechEntry = {
  name?: string; url?: string; startDate?: string; endDate?: string
  city?: string; country?: string; online?: boolean
}

export function fromConfsTech(entries: ConfsTechEntry[]): RawEvent[] {
  return entries
    .filter((e) => e.name && e.url && e.startDate)
    .map((e) => ({
      title: e.name!.trim(),
      start: e.startDate!,
      end: e.endDate || e.startDate!,
      location: [e.city, e.country].filter(Boolean).join(", "),
      online: e.online === true,
      href: e.url!,
      allDay: true,
      source: "confs-tech" as const,
    }))
}

// ── Normalisation into the published event shape ──────────────────────────────

export function classifyEvent(e: RawEvent): EventKind {
  if (/workshop|training|hackathon|bootcamp/i.test(e.title)) return "Workshop"
  if (/\bconf\b|conference|summit|rustweek|\bfest\b|rustconf|eurorust|oxidize|rust ?nation|\bdays?\b/i.test(e.title)) return "Conference"
  if (e.end > e.start) return "Conference"
  if (e.source === "confs-tech") return "Conference"
  return "Meetup"
}

/** "Brünigstrasse 18, 6005 Luzern, Switzerland" -> "Luzern, Switzerland". */
export function shortLocation(location: string, online: boolean): string {
  const parts = location.split(",").map((p) => p.trim()).filter(Boolean)
  const named = parts
    .map((p) => p.replace(/\b\d[\d\s-]*\b/g, "").replace(/\s{2,}/g, " ").trim())
    .filter((p) => p.length > 1 && !/\d/.test(p))
  const unique = [...new Set(named)]
  const place = unique.slice(-2).join(", ")
  if (!place) return online ? "Online" : ""
  return online && !/online/i.test(place) ? `${place} · Online` : place
}

/** Same event from two feeds: compare names without years/punctuation, same start month. */
export function eventKey(e: RawEvent): string {
  const name = e.title.toLowerCase().replace(/\b(19|20)\d{2}\b/g, "").replace(/[^a-z]/g, "")
  return `${name}|${e.start.slice(0, 7)}`
}

export function toPublishedEvent(e: RawEvent): Record<string, unknown> {
  const [y, m, d] = e.start.split("-")
  const [, em, ed] = e.end.split("-")
  const day = e.end !== e.start && em === m ? `${Number(d)}–${Number(ed)}` : String(Number(d))
  const kind = classifyEvent(e)
  const where = shortLocation(e.location, e.online)
  return {
    title: e.title,
    day,
    month: MONTHS[Number(m) - 1],
    year: y,
    meta: [kind, where].filter(Boolean).join(" · "),
    href: e.href,
    kind,
    startDate: e.start,
    endDate: e.end,
    recurring: false,
    expiresAt: addDays(e.end, 1),
  }
}

/** Upcoming events within the horizon, de-duplicated across feeds, soonest first. */
export function selectUpcoming(events: RawEvent[], today: string): RawEvent[] {
  const meetupLimit = addDays(today, MEETUP_HORIZON_DAYS)
  const confLimit = addDays(today, CONFERENCE_HORIZON_DAYS)
  const byKey = new Map<string, RawEvent>()
  // confs.tech first so its cleaner fields win a collision with the calendar.
  const ordered = [...events].sort((a, b) => (a.source === b.source ? 0 : a.source === "confs-tech" ? -1 : 1))
  for (const e of ordered) {
    if (e.end < today) continue
    const limit = classifyEvent(e) === "Conference" ? confLimit : meetupLimit
    if (e.start > limit) continue
    const key = eventKey(e)
    if (!byKey.has(key)) byKey.set(key, e)
  }
  return [...byKey.values()].sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title))
}

// ── Scanner core ─────────────────────────────────────────────────────────────

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: UA, next: { revalidate: 0 } })
    return res.ok ? await res.text() : null
  } catch {
    return null
  }
}

export async function collectEvents(ctx: ScanContext): Promise<ScanResult> {
  const log: ScanLog = {
    source: "events", startedAt: new Date().toISOString(),
    found: 0, added: 0, skipped: 0, errors: [], stages: {}, notes: [],
  }
  const items: Candidate[] = []
  const today = new Date().toISOString().slice(0, 10)
  const year = Number(today.slice(0, 4))

  const raw: RawEvent[] = []
  const ics = await fetchText(CALENDAR_ICS)
  if (ics) {
    const parsed = parseIcs(ics)
    log.stages!.calendar = parsed.length
    raw.push(...parsed)
  } else {
    log.errors.push("Rust Community Calendar could not be fetched")
  }
  for (const y of [year, year + 1]) {
    const body = await fetchText(CONFS_TECH(y))
    if (!body) continue // next year's file only appears once the first conference is announced
    try {
      const parsed = fromConfsTech(JSON.parse(body) as ConfsTechEntry[])
      log.stages![`confsTech_${y}`] = parsed.length
      raw.push(...parsed)
    } catch {
      log.errors.push(`confs.tech ${y}: unparseable JSON`)
    }
  }

  const upcoming = selectUpcoming(raw, today)
  log.found = upcoming.length
  for (const e of upcoming) {
    if (ctx.isKnown(e.href)) { log.skipped++; continue }
    const extracted = toPublishedEvent(e)
    items.push({
      id: `event-${e.source}-${e.start}-${eventKey(e)}`,
      type: "events", status: "pending", source: `events-${e.source}`,
      sourceUrl: e.href, foundAt: new Date().toISOString(),
      confidence: 0.95, whyMatched: `${extracted.kind} on ${e.start} (${e.source})`,
      rawText: `${e.title}\n${e.location}`.slice(0, 500),
      extracted,
    })
  }
  log.stages!.queued = items.length
  log.finishedAt = new Date().toISOString()
  return { log, items }
}
