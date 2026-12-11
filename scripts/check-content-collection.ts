/**
 * Guard for the content-collection path: the structured events parser and the
 * DeepSeek spend cap. Pure functions, no DB and no network.
 * Run: tsx scripts/check-content-collection.ts
 */
import {
  parseIcs, pickEventLink, classifyEvent, shortLocation, toPublishedEvent, selectUpcoming, fromConfsTech,
  type RawEvent,
} from "@/lib/pipeline/scan/events"

let failed = 0
function assert(label: string, cond: boolean) { if (!cond) { console.error(`x ${label}`); failed++ } }

// ── iCalendar parsing ────────────────────────────────────────────────────────
const ics = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "DTSTART:20261212T160000Z",
  "DTEND:20261212T170000Z",
  "DESCRIPTION:Talk night<br>For full details see: <a href=\"https://www.meetup.com/rust-x/events/317399435\">link</a>",
  "SUMMARY:Rust X Meetup (online)",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20270907",
  "DTEND;VALUE=DATE:20270911",
  "DESCRIPTION:More info at https://rustconf.com/",
  "LOCATION:Vancouver Convention Centre\\, Vancouver\\, BC V6C 3G3\\, Canada + Online",
  "SUMMARY:RustConf 2027",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;TZID=Europe/Berlin:20261215T190000",
  "DTEND;TZID=Europe/Berlin:20261215T210000",
  "DESCRIPTION:Long description that is folded across",
  "  lines https://lu.ma/abc123",
  "SUMMARY:Berlin Rust Workshop",
  "LOCATION:Somestr. 5\\, 10115 Berlin\\, Germany",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART:20261220T180000Z",
  "RRULE:FREQ=MONTHLY",
  "DESCRIPTION:https://example.com/recurring",
  "SUMMARY:Recurring master",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART:20261221T180000Z",
  "DESCRIPTION:no link here",
  "SUMMARY:Linkless",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n")

const parsed = parseIcs(ics)
assert("parses 3 usable events (skips RRULE + linkless)", parsed.length === 3)
const meetup = parsed.find((e) => e.title.startsWith("Rust X"))!
const conf = parsed.find((e) => e.title === "RustConf 2027")!
const workshop = parsed.find((e) => e.title === "Berlin Rust Workshop")!
assert("UTC date", meetup.start === "2026-12-12" && meetup.end === "2026-12-12")
assert("online detected from summary", meetup.online === true)
assert("meetup link picked from HTML", meetup.href === "https://www.meetup.com/rust-x/events/317399435")
assert("all-day DTEND made inclusive", conf.start === "2027-09-07" && conf.end === "2027-09-10")
assert("escaped commas unescaped", conf.location.includes("Vancouver, BC"))
assert("TZID date", workshop.start === "2026-12-15")
assert("folded line unfolded before link search", workshop.href === "https://lu.ma/abc123")

// ── Link picking ─────────────────────────────────────────────────────────────
assert("prefers event page over profile", pickEventLink("by https://github.com/someone see https://www.meetup.com/g/events/1") === "https://www.meetup.com/g/events/1")
assert("skips chat links", pickEventLink("chat https://matrix.to/#/#x:matrix.org site https://rust-luzern.ch/") === "https://rust-luzern.ch/")
assert("trailing punctuation stripped", pickEventLink("see https://example.org/event.") === "https://example.org/event")
assert("no url -> null", pickEventLink("nothing") === null)

// ── Classification and display fields ────────────────────────────────────────
assert("meetup", classifyEvent(meetup) === "Meetup")
assert("conference by name", classifyEvent(conf) === "Conference")
assert("workshop by name", classifyEvent(workshop) === "Workshop")
assert("short location drops street/postcode", shortLocation("Somestr. 5, 10115 Berlin, Germany", false) === "Berlin, Germany")
assert("online-only location", shortLocation("", true) === "Online")
assert("hybrid location", shortLocation("Lisbon, Portugal", true) === "Lisbon, Portugal · Online")

const pubConf = toPublishedEvent(conf)
assert("range day label", pubConf.day === "7–10")
assert("month label", pubConf.month === "Sep" && pubConf.year === "2027")
assert("expires day after end", pubConf.expiresAt === "2027-09-11")
assert("meta carries kind", String(pubConf.meta).startsWith("Conference · "))
const pubMeetup = toPublishedEvent(meetup)
assert("single day label", pubMeetup.day === "12")

// ── Selection: horizon, past events, cross-feed dedup ────────────────────────
const ct = fromConfsTech([
  { name: "RustConf 2027", url: "https://rustconf.com/rustconf-2027", startDate: "2027-09-07", endDate: "2027-09-10", city: "Vancouver", country: "Canada", online: true },
  { name: "Old Conf", url: "https://old.example", startDate: "2026-01-01", endDate: "2026-01-02" },
])
const farMeetup: RawEvent = { ...meetup, title: "Far Meetup", start: "2027-06-01", end: "2027-06-01", href: "https://example.com/far" }
const picked = selectUpcoming([...parsed, ...ct, farMeetup], "2026-12-11")
assert("past conference dropped", !picked.some((e) => e.title === "Old Conf"))
assert("meetup beyond 60-day horizon dropped", !picked.some((e) => e.title === "Far Meetup"))
assert("conference within a year kept", picked.some((e) => e.title === "RustConf 2027"))
assert("cross-feed duplicate collapsed", picked.filter((e) => e.title === "RustConf 2027").length === 1)
assert("confs.tech wins the collision", picked.find((e) => e.title === "RustConf 2027")!.source === "confs-tech")
assert("sorted soonest first", picked[0].start <= picked[picked.length - 1].start)

// ── DeepSeek spend cap (no network: budget is checked before any request) ────
async function budgetChecks() {
  process.env.DEEPSEEK_API_KEY = "test-key-never-sent"
  process.env.DEEPSEEK_MAX_CALLS_PER_RUN = "0"
  const { extractWithDeepSeek, resetDeepSeekUsage, getDeepSeekUsage, deepSeekBudgetLeft } = await import("@/lib/admin/deepseek")
  resetDeepSeekUsage()
  assert("zero budget -> none left", deepSeekBudgetLeft("jobs") === false)
  const r = await extractWithDeepSeek("jobs", "Rust engineer")
  assert("budget exhausted is reported, not an error to degrade on", r.ok === false && r.budgetExhausted === true)
  assert("no call counted", getDeepSeekUsage().calls === 0 && getDeepSeekUsage().budgetHits === 1)
  process.env.DEEPSEEK_MAX_CALLS_PER_RUN = "40"
  resetDeepSeekUsage()
  assert("fresh budget allows jobs", deepSeekBudgetLeft("jobs") === true)
  assert("fresh budget allows ancillary types", deepSeekBudgetLeft("pulse") === true)
}

budgetChecks().then(() => {
  if (failed > 0) {
    console.error(`\n✗ ${failed} content-collection assertion(s) failed`)
    process.exit(1)
  }
  console.log("✓ content-collection: calendar + confs.tech parsing, event selection, and DeepSeek spend cap all correct")
})
