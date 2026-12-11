#!/usr/bin/env node
/**
 * Weekly data-health report for the curated content types.
 *
 * Jobs, events and news maintain themselves (expiry + liveness sweeps in the
 * collect-content run); repos are maintained by refresh-github. Curated types -
 * funders, grants, companies, portals, learning, authors, pulse - are written by
 * people, and deciding that a programme has ended or a company has moved is a
 * human call. So this job detects and reports; it never edits data.
 *
 * Reads the published snapshot (content/*.json) from the checkout: zero database
 * access, so it costs no Neon compute or transfer. No dependencies beyond Node.
 *
 * Link verdicts, by certainty:
 *   broken   404 / 410 / domain no longer resolves     -> a problem
 *   moved    final URL is on a different site          -> a problem (check it)
 *   flaky    timeout / 5xx                             -> reported, not counted
 *   blocked  401 / 403 / 429 (bot protection)          -> informational only
 *
 * Usage: node scripts/check-data-health.mjs [report.md]
 * Exit code 0 always; the problem count is printed as `problems=<n>` for CI.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs"

const CURATED = ["funders", "grants", "companies", "portals", "learning", "authors", "pulse"]
const STALE_DAYS = 180
const UA = "Mozilla/5.0 (compatible; osspath-data-health/1.0; +https://osspath.com)"

const load = (t) => (existsSync(`content/${t}.json`) ? JSON.parse(readFileSync(`content/${t}.json`, "utf8")) : [])
const data = Object.fromEntries([...CURATED, "jobs", "events", "news"].map((t) => [t, load(t)]))
const label = (x) => x.name || x.title || x.role || x.slug || x.href

// ── Links ────────────────────────────────────────────────────────────────────

// Short-link domains that redirect to their own service are not a "move".
const ALIASES = { "discord.gg": "discord.com", "youtu.be": "youtube.com", "t.me": "telegram.org" }
const host = (u) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return ALIASES[h] ?? h } catch { return "" } }
const sameSite = (a, b) => { const x = host(a), y = host(b); return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`) }

async function probe(url) {
  for (const method of ["HEAD", "GET"]) {
    try {
      const res = await fetch(url, { method, redirect: "follow", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000) })
      // Many servers mishandle HEAD; only trust a HEAD that succeeded.
      if (method === "HEAD" && res.status >= 400) continue
      const s = res.status
      if (s === 404 || s === 410) return { verdict: "broken", detail: String(s) }
      if (s === 401 || s === 403 || s === 429) return { verdict: "blocked", detail: String(s) }
      if (s >= 500) return { verdict: "flaky", detail: String(s) }
      if (res.url && !sameSite(url, res.url)) return { verdict: "moved", detail: res.url }
      return { verdict: "ok" }
    } catch (e) {
      if (method === "HEAD") continue
      const code = e?.cause?.code || e?.name || "error"
      // ENOTFOUND is a definitive "no such domain"; EAI_AGAIN is a transient DNS failure.
      if (code === "ENOTFOUND") return { verdict: "broken", detail: "domain does not resolve" }
      return { verdict: "flaky", detail: code }
    }
  }
}

const links = []
for (const t of CURATED) for (const x of data[t]) if (x.href) links.push({ t, x })
const results = []
let next = 0
await Promise.all(Array.from({ length: 10 }, async () => {
  while (next < links.length) { const l = links[next++]; results.push({ ...l, ...(await probe(l.x.href)) }) }
}))

// ── Integrity ────────────────────────────────────────────────────────────────

const integrity = []
const slugSet = (t) => new Set(data[t].map((x) => x.slug).filter(Boolean))
const funders = slugSet("funders"), companies = slugSet("companies")
for (const g of data.grants) if (g.funder_slug && !funders.has(g.funder_slug)) integrity.push(`grants/${g.slug}: funder \`${g.funder_slug}\` does not exist`)
for (const f of data.funders) if (f.company_slug && !companies.has(f.company_slug)) integrity.push(`funders/${f.slug}: company \`${f.company_slug}\` does not exist`)
for (const c of data.companies) if (c.parent_org && !companies.has(c.parent_org)) integrity.push(`companies/${c.slug}: parent \`${c.parent_org}\` does not exist`)
for (const t of Object.keys(data)) {
  const seen = new Set()
  for (const x of data[t]) {
    if (x.slug) { if (seen.has(x.slug)) integrity.push(`${t}: duplicate slug \`${x.slug}\``); seen.add(x.slug) }
    if (!x.href) integrity.push(`${t}/${label(x)}: no link`)
  }
}
for (const j of data.jobs) if (!j.role || !j.company) integrity.push(`jobs/${j.slug}: missing role or company`)
for (const j of data.jobs) for (const k of ["tags", "topics"]) if (!Array.isArray(j[k])) integrity.push(`jobs/${j.slug}: \`${k}\` is not a list`)
for (const e of data.events) if (!e.expiresAt) integrity.push(`events/${e.title}: no expiry date (would never leave the site)`)

// Informational: curated rows nobody has looked at in a long time.
const today = Date.now()
const stale = []
for (const t of CURATED) for (const x of data[t]) {
  const age = x.checkedAt ? (today - Date.parse(x.checkedAt)) / 864e5 : Infinity
  if (age > STALE_DAYS) stale.push(`${t}/${label(x)} (${x.checkedAt ? `checked ${x.checkedAt}` : "never checked"})`)
}

// ── Report ───────────────────────────────────────────────────────────────────

const by = (v) => results.filter((r) => r.verdict === v).sort((a, b) => a.t.localeCompare(b.t))
const broken = by("broken"), moved = by("moved"), flaky = by("flaky"), blocked = by("blocked")
const problems = broken.length + moved.length + integrity.length
const line = (r) => `- **${r.t}** · ${label(r.x)} — ${r.x.href}${r.detail ? ` (${r.verdict === "moved" ? `now ${r.detail}` : r.detail})` : ""}`

const md = [
  `Automated weekly check of curated content (\`scripts/check-data-health.mjs\`). It reports; it never edits data.`,
  ``,
  `**${problems} problem(s)** · ${results.length} links checked · ${new Date().toISOString().slice(0, 10)}`,
  ``,
  `### Broken links (${broken.length})`, ...(broken.length ? broken.map(line) : ["None."]), ``,
  `### Moved to another site (${moved.length})`, `Check whether the destination is still the same thing (a programme can end and redirect to an announcement).`,
  ...(moved.length ? moved.map(line) : ["None."]), ``,
  `### Data integrity (${integrity.length})`, ...(integrity.length ? integrity.map((s) => `- ${s}`) : ["None."]), ``,
  `<details><summary>Unreachable this week, may be temporary (${flaky.length})</summary>`, ``, ...(flaky.length ? flaky.map(line) : ["None."]), ``, `</details>`,
  `<details><summary>Blocked automated checks — usually fine (${blocked.length})</summary>`, ``, ...(blocked.length ? blocked.map(line) : ["None."]), ``, `</details>`,
  `<details><summary>Not reviewed in ${STALE_DAYS}+ days (${stale.length})</summary>`, ``, ...(stale.length ? stale.map((s) => `- ${s}`) : ["None."]), ``, `</details>`,
].join("\n")

const out = process.argv[2]
if (out) writeFileSync(out, md + "\n")
else console.log(md)
console.log(`problems=${problems}`)
