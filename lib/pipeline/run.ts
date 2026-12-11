import type { Candidate, ScanContext } from "./types"
import type { ScanJob } from "./dispatch"
import type { ContentType } from "@/lib/admin/types"
import type { PipelineReport } from "@/lib/admin/pipeline-runs"
import { heartbeat } from "@/lib/admin/pipeline-runs"
import { markSourceRun } from "@/lib/admin/sources"
import { CONTENT_TYPES } from "@/lib/admin/content-schema"
import { SOURCE_PROBES } from "./probes"
import { loadBlocklist, isBlocked, blockUrl, normalizeUrl, type Blocklist } from "@/lib/admin/lists"
import { publishedHrefSet, publishBatch, removeExpired, publishedLinks, removeByIds } from "./store"
import { slugify, deriveJobSlug } from "./slug"
import { runEnrichment, enrichInputForRepo, parseRepoRef } from "./enrich"
import { extractWithDeepSeek, resetDeepSeekUsage, deepSeekUsageNote, getDeepSeekUsage } from "@/lib/admin/deepseek"

const EXPIRING_TYPES: ContentType[] = ["jobs", "events"]

// Types whose published links are re-checked every run. News has no expiry, but
// a story whose page is gone is worth nothing to a reader.
const LIVENESS_TYPES: ContentType[] = ["jobs", "events", "news"]

// A posting with no stated expiry is assumed stale after this long. Most job
// boards close or delist a role within 30-45 days, and the liveness sweep below
// removes ones that disappear sooner.
const JOB_TTL_DAYS = 45

// Job sources whose scanner already ran DeepSeek on the item (free-text input).
// Everything else that yields jobs is parsed deterministically from structured
// data and gets a DeepSeek review in Phase 4 instead.
const AI_EXTRACTED_JOB_SOURCES = new Set(["hn-hiring", "twir"])

// Deterministic spam markers; matches here are rejected and blocklisted without
// spending a DeepSeek call. The DeepSeek reviewer (later) handles subtler cases.
const SPAM_RE = /\b(casino|porn|viagra|essay writing|forex signals|crypto pump|buy followers)\b/i

function candidateHref(c: Candidate): string {
  return String((c.extracted as Record<string, unknown>)?.href ?? c.sourceUrl ?? "")
}

function toPublished(type: ContentType, c: Candidate, today: string, expiresAt: string): Record<string, unknown> {
  const data: Record<string, unknown> = { ...c.extracted, checkedAt: today }
  // Invariant: published jobs are renderable. /jobs/[slug] uses dynamicParams =
  // false, so a job must carry a slug (and company_slug for company links).
  // Derive them here rather than dropping malformed records downstream, so the
  // exported snapshot faithfully represents what is published.
  if (type === "jobs") {
    // The job card and search index treat these as arrays; not every scanner sets them.
    for (const k of ["tags", "topics"]) if (!Array.isArray(data[k])) data[k] = []
    if (!data.expiresAt) data.expiresAt = expiresAt
    if (!data.slug) data.slug = deriveJobSlug(data)
    if (!data.company_slug && data.company) data.company_slug = slugify(String(data.company))
  }
  if (type === "companies" && !data.slug && data.name) data.slug = slugify(String(data.name))
  return data
}

/**
 * Strict "is this page gone?" check for content that is already published.
 * Only 404 and 410 count. A 403/429/5xx or a timeout usually means the site
 * blocks bots or is briefly down, and unpublishing on that evidence would empty
 * the page of perfectly good listings (LinkedIn, Indeed and Glassdoor all 403 a
 * script). A HEAD 404 is confirmed with a GET, since some servers mishandle HEAD.
 */
export async function isDefinitelyGone(url: string): Promise<boolean> {
  const headers = { "User-Agent": "osspath.com/pipeline 1.0" }
  try {
    const head = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(10_000), headers })
    if (head.status !== 404 && head.status !== 410) return false
    const get = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(10_000), headers })
    return get.status === 404 || get.status === 410
  } catch {
    return false
  }
}

/** Ids of published items whose page is definitively gone. Bounded concurrency. */
async function findGonePublished(links: { id: string; href: string }[]): Promise<string[]> {
  const gone: string[] = []
  const BATCH = 8
  for (let i = 0; i < links.length; i += BATCH) {
    const batch = links.slice(i, i + BATCH)
    const results = await Promise.all(batch.map(async (l) => ((await isDefinitelyGone(l.href)) ? l.id : null)))
    for (const id of results) if (id) gone.push(id)
  }
  return gone
}

/**
 * DeepSeek review of a job parsed from a structured board. The board supplies
 * company, role and URL (authoritative); the model decides whether Rust is truly
 * the role's primary language and fills the judgment fields (note, tags,
 * topics, remote). Outcomes:
 *   - "accept"  - merged record
 *   - "reject"  - model says not a Rust role
 *   - "defer"   - per-run budget spent; leave it for the next run
 *   - "degrade" - model unavailable (no key, 402 out of balance, network);
 *                 publish the deterministic record, as before this step existed
 */
async function reviewJob(c: Candidate): Promise<"accept" | "reject" | "defer" | "degrade"> {
  if (!process.env.DEEPSEEK_API_KEY) return "degrade"
  const x = c.extracted as Record<string, unknown>
  const text = `Role: ${x.role ?? ""}\nCompany: ${x.company ?? ""}\nURL: ${x.href ?? ""}\n\n${c.rawText ?? ""}`
  const result = await extractWithDeepSeek("jobs", text)
  if (result.budgetExhausted) return "defer"
  if (!result.ok || !result.data) return "degrade"
  if ((result.data as { skip?: boolean }).skip === true) return "reject"
  const ai = result.data
  c.extracted = {
    ...x,
    ...(typeof ai.note === "string" && ai.note ? { note: ai.note } : {}),
    ...(Array.isArray(ai.tags) ? { tags: ai.tags } : {}),
    ...(Array.isArray(ai.topics) ? { topics: ai.topics } : {}),
    ...(typeof ai.remoteConfirmed === "boolean" ? { remoteConfirmed: ai.remoteConfirmed } : {}),
    ...(typeof ai.rustMentioned === "boolean" ? { rustMentioned: ai.rustMentioned } : {}),
    // Structured fields from the board stay authoritative.
    company: x.company, role: x.role, href: x.href,
    aiReviewed: true,
  }
  return "accept"
}

/** HTTP liveness check. Returns the set of candidate hrefs that are dead. */
async function findDeadUrls(urls: string[]): Promise<Set<string>> {
  const dead = new Set<string>()
  const BATCH = 8
  for (let i = 0; i < urls.length; i += BATCH) {
    const batch = urls.slice(i, i + BATCH)
    await Promise.all(
      batch.map(async (url) => {
        if (!url.startsWith("http")) { dead.add(url); return }
        try {
          let res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(8_000), headers: { "User-Agent": "osspath.com/pipeline 1.0" } })
          if (res.status === 405) {
            res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(8_000), headers: { "User-Agent": "osspath.com/pipeline 1.0" } })
          }
          if (!res.ok) dead.add(url)
        } catch { dead.add(url) }
      }),
    )
    if (i + BATCH < urls.length) await new Promise((r) => setTimeout(r, 250))
  }
  return dead
}

/**
 * Tier 1 (Repository Enrichment): discover, enrich, and publish to PostgreSQL
 * for a held run. Processes everything in memory and publishes once. Mutates
 * `report` in place and returns whether the published dataset changed (dirty)
 * - the shape a Tier1 function needs to compose with runPipelineOrchestrator.
 */
export async function runPipeline(
  runId: string,
  jobs: ScanJob[],
  report: PipelineReport,
): Promise<{ dirty: boolean }> {
  const today = new Date().toISOString().slice(0, 10)
  const expiry = new Date()
  expiry.setUTCDate(expiry.getUTCDate() + JOB_TTL_DAYS)
  const expiresAt = expiry.toISOString().slice(0, 10)
  let dirty = false
  resetDeepSeekUsage()

  // ── Phase 0: cleanup - remove expired jobs/events ──────────────────────────
  for (const type of EXPIRING_TYPES) {
    try {
      const removed = await removeExpired(type, today)
      if (removed > 0) { report.removed[type] = removed; dirty = true }
    } catch (e) {
      report.errors.push(`cleanup ${type}: ${String(e)}`)
    }
  }
  await heartbeat(runId)

  // ── Phase 0.5: liveness - unpublish jobs/events/news whose page is gone ────
  // Expiry dates are a guess; a 404 is evidence. Only definitive 404/410 count.
  for (const type of LIVENESS_TYPES) {
    try {
      const gone = await findGonePublished(await publishedLinks(type))
      const removed = await removeByIds(gone)
      if (removed > 0) {
        report.removed[type] = (report.removed[type] ?? 0) + removed
        report.notes!.push(`liveness: removed ${removed} ${type} whose page returns 404/410`)
        dirty = true
      }
    } catch (e) {
      report.errors.push(`liveness ${type}: ${String(e)}`)
    }
    await heartbeat(runId)
  }

  // ── Phase 1: scan - collect candidates, drop blocklisted ───────────────────
  const blocklist: Blocklist = await loadBlocklist()
  const publishedByType = new Map<ContentType, Set<string>>()
  for (const type of CONTENT_TYPES) publishedByType.set(type, await publishedHrefSet(type))
  const knownHrefs = new Set<string>()
  for (const set of publishedByType.values()) for (const h of set) knownHrefs.add(h)

  // Lets each core skip expensive extraction for already-known/blocklisted URLs.
  const ctx: ScanContext = {
    isKnown: (href: string) => knownHrefs.has(normalizeUrl(href)) || isBlocked(blocklist, { url: href }),
  }

  const candidates: Candidate[] = []
  // Watermarks are committed only after Phase 5 has stored what the source
  // yielded (at-least-once). Marking at collect time lost a whole night of
  // collected items when a run died before publishing.
  const pendingMarks: { id: string; type: ContentType; fingerprint?: string }[] = []
  for (const { source, collect } of jobs) {
    try {
      // Cheap fingerprint fast-exit: skip the full scan if the source's
      // latest-item signal is unchanged since last run.
      const probe = SOURCE_PROBES[source.kind]
      const fingerprint = probe ? await probe() : null
      if (fingerprint && fingerprint === source.fingerprint) {
        report.notes!.push(`${source.kind}: unchanged, skipped`)
        await markSourceRun(source.id, fingerprint)
        continue
      }

      const { log, items } = await collect(ctx)
      report.scanned += items.length
      report.perSource![log.source] = (report.perSource![log.source] ?? 0) + items.length
      for (const it of items) {
        if (isBlocked(blocklist, { url: candidateHref(it), text: it.rawText })) { report.blocked++; continue }
        candidates.push(it)
      }
      if (log.errors?.length) report.errors.push(...log.errors.map((e) => `${log.source}: ${e}`))
      // Record the watermark after publish: lastRun (interval gate) and the new
      // fingerprint (fast-exit gate). A null fingerprint leaves the stored one untouched.
      pendingMarks.push({ id: source.id, type: source.type as ContentType, fingerprint: fingerprint ?? undefined })
    } catch (e) {
      report.errors.push(`scan ${source.kind}: ${String(e)}`)
    }
  }
  await heartbeat(runId)

  // ── Phase 2: dedup against already-published content ───────────────────────
  // Also de-duplicates within the batch: two sources (or two TWIR sections)
  // naming the same URL in one run used to both pass and publish twice.
  const fresh = candidates.filter((c) => {
    const set = publishedByType.get(c.type)
    if (!set) return true
    const href = normalizeUrl(candidateHref(c))
    if (href && set.has(href)) { report.skipped++; return false }
    if (href) set.add(href)
    return true
  })
  await heartbeat(runId)

  // ── Phase 3: verify - drop dead links ──────────────────────────────────────
  const dead = await findDeadUrls(fresh.map(candidateHref))
  const live = fresh.filter((c) => !dead.has(candidateHref(c)))
  report.verified = live.length
  await heartbeat(runId)

  // ── Phase 4: review - deterministic quality gate + auto-blocklist spam ─────
  const accepted: Candidate[] = []
  let aiAccepted = 0, aiRejected = 0, aiDeferred = 0, aiDegraded = 0
  for (const c of live) {
    const href = candidateHref(c)
    const text = `${c.rawText ?? ""} ${JSON.stringify(c.extracted)}`
    if (SPAM_RE.test(text)) {
      report.skipped++
      try { await blockUrl(href, "reviewer: spam heuristic") } catch { /* best effort */ }
      continue
    }
    if (c.type === "jobs" && !AI_EXTRACTED_JOB_SOURCES.has(c.source)) {
      const verdict = await reviewJob(c)
      if (verdict === "reject") {
        aiRejected++
        report.skipped++
        // Negative cache: a rejected posting is blocklisted so later runs never
        // pay to review the same URL again.
        try { await blockUrl(href, "reviewer: deepseek - Rust is not the role's primary language") } catch { /* best effort */ }
        continue
      }
      if (verdict === "defer") { aiDeferred++; continue }
      if (verdict === "degrade") aiDegraded++
      else aiAccepted++
    }
    accepted.push(c)
  }
  report.reviewed = accepted.length
  if (aiAccepted + aiRejected + aiDeferred + aiDegraded > 0) {
    report.notes!.push(
      `job review: ${aiAccepted} accepted, ${aiRejected} rejected as non-Rust, ` +
      `${aiDeferred} deferred (budget), ${aiDegraded} published unreviewed (model unavailable)`,
    )
  }
  await heartbeat(runId)

  // ── Phase 4.5: enrich - no repo reaches Postgres unenriched (fail closed) ──
  // OSS candidates are turned into fully enriched records (crates, deps,
  // features, MSRV, license, ...) before publish. A repo whose manifests can't
  // be fetched is held back, not published bare; it is re-enriched next run.
  const toPublish: Candidate[] = []
  let enrichedCount = 0
  let heldBack = 0
  for (const c of accepted) {
    if (c.type !== "oss") { toPublish.push(c); continue }
    const ref = parseRepoRef(candidateHref(c))
    if (!ref) { heldBack++; report.errors.push(`enrich: unparseable href ${candidateHref(c)}`); continue }
    const outcome = await runEnrichment(enrichInputForRepo(ref, c.extracted))
    if (!outcome.ok) {
      heldBack++
      report.errors.push(`enrich ${ref.owner}/${ref.repo}: ${outcome.enricher}: ${outcome.error}`)
      await heartbeat(runId)
      continue
    }
    const cargo = outcome.enrichment.cargo as { dependencies?: string[] } | undefined
    c.extracted = {
      ...c.extracted,
      enrichment: outcome.enrichment,
      dependencies: cargo?.dependencies ?? [],
      depsCheckedAt: outcome.enrichment.enrichedAt.slice(0, 10),
    }
    enrichedCount++
    toPublish.push(c)
    await heartbeat(runId)
  }
  if (enrichedCount > 0 || heldBack > 0) {
    report.notes!.push(`Enriched ${enrichedCount} repo(s)` + (heldBack > 0 ? `, held back ${heldBack} (retry next run)` : ""))
  }
  await heartbeat(runId)

  // ── Phase 5: publish once ──────────────────────────────────────────────────
  const byType = new Map<ContentType, Record<string, unknown>[]>()
  for (const c of toPublish) {
    const list = byType.get(c.type) ?? []
    list.push(toPublished(c.type, c, today, expiresAt))
    byType.set(c.type, list)
  }
  const failedTypes = new Set<ContentType>()
  for (const [type, items] of byType) {
    try {
      const n = await publishBatch(type, items)
      if (n > 0) { report.added[type] = (report.added[type] ?? 0) + n; report.published += n; dirty = true }
    } catch (e) {
      failedTypes.add(type)
      report.errors.push(`publish ${type}: ${String(e)}`)
    }
  }
  await heartbeat(runId)

  // ── Phase 6: commit source watermarks ──────────────────────────────────────
  // A source whose items failed to store keeps its old watermark, so the next
  // run scans it again (href dedup makes the retry idempotent).
  for (const mark of pendingMarks) {
    if (failedTypes.has(mark.type)) continue
    try { await markSourceRun(mark.id, mark.fingerprint) } catch (e) { report.errors.push(`watermark: ${String(e)}`) }
  }
  if (getDeepSeekUsage().calls > 0 || getDeepSeekUsage().budgetHits > 0) report.notes!.push(deepSeekUsageNote())

  return { dirty }
}
