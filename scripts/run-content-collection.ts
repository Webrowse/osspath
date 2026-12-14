/**
 * CLI: collect fresh jobs, events, news and community content, then publish
 * what changed. Run by .github/workflows/collect-content.yml every two days.
 *
 * Same Tier 1 as the admin Refresh (lib/pipeline/run.ts): due sources only,
 * expiry + liveness sweeps, dedup, verification, DeepSeek review of jobs, store.
 * Three deliberate differences keep it cheap enough to run unattended:
 *
 *   1. Repo discovery is excluded (github-oss, rust-bytes). Enriching new repos
 *      is the slow, GitHub-API-heavy part of a Refresh - it is what turned a
 *      local Refresh into a 1.5-hour run - and it rewrites the 25 MB oss.json.
 *      It stays a manual admin action.
 *   2. Tier 2 (corpus intelligence) is skipped. It recomputes repo similarity
 *      and the knowledge graph, which jobs and events cannot change, and it
 *      reads the whole oss corpus out of Neon three times to do it. A content
 *      source can still yield a repo (TWIR's crate of the week); it is stored in
 *      Postgres and carried out by the weekly refresh-github run, which always
 *      runs Tier 2 and a full snapshot. Repos have one owner; this job is not it.
 *   3. Tier 3 publishes a scoped snapshot of the content types this job owns
 *      (MANAGED_TYPES, ~100 KB), never oss, which is never re-read.
 *
 * Net effect on the free tiers: about a megabyte of Neon transfer and a few
 * minutes of compute per run; DeepSeek capped at DEEPSEEK_MAX_CALLS_PER_RUN.
 *
 * If another run holds the pipeline lock, exits 0 - an overlapping tick is
 * expected, not a failure (same convention as the other cron scripts).
 *
 * Run: tsx scripts/run-content-collection.ts
 * Env: DATABASE_URL, DEEPSEEK_API_KEY, GITHUB_TOKEN, GITHUB_PUBLISH_TOKEN, PUBLISH_REPO
 */
import { config } from "dotenv"

// Load env before the Prisma client is constructed (dynamic import in main()).
config({ path: ".env.local" })
config()

/** Source kinds that feed the repo corpus; left to the manual admin Refresh. */
const REPO_DISCOVERY_KINDS = new Set(["github-oss", "rust-bytes"])

/**
 * Sources that refuse GitHub-hosted runners. Reddit answers requests from
 * Actions IP ranges with an HTML block page instead of JSON, so in CI the source
 * only ever logs two errors. It still runs from the local admin Refresh, and
 * because it is filtered out here rather than failing, its watermark stays due
 * for that run.
 */
const LOCAL_ONLY_KINDS = new Set(["reddit"])

/**
 * Content types this job owns. Every run re-exports all of them (they are
 * ~100 KB together) and lets the publisher's blob-hash gate skip what is
 * unchanged. Exporting only what *this* run touched would leave a deletion made
 * elsewhere - an expiry sweep in a run that crashed before publishing, an admin
 * edit - stranded in Postgres; exporting the whole managed set makes the files
 * converge on the database every run.
 */
const MANAGED_TYPES = ["jobs", "events", "news", "pulse", "companies", "portals"] as const

function emptyReport() {
  return {
    added: {}, removed: {}, scanned: 0, blocked: 0, verified: 0, reviewed: 0,
    published: 0, skipped: 0, errors: [] as string[], notes: [] as string[], perSource: {},
  }
}

async function main() {
  const { acquireRun, finishRun } = await import("@/lib/admin/pipeline-runs")
  const { dueScanJobs } = await import("@/lib/pipeline/dispatch")
  const { runPipeline } = await import("@/lib/pipeline/run")
  const { runPipelineOrchestrator } = await import("@/lib/pipeline/orchestrator")
  const { publishCurrentSnapshot, publishNote } = await import("@/lib/pipeline/publish")

  const { waitForDatabase } = await import("@/lib/db-ready")
  await waitForDatabase()
  const acq = await acquireRun()
  if (!acq.acquired) {
    console.log(`Skipped: run ${acq.active.id} already active (status=${acq.active.status})`)
    process.exit(0)
  }

  const runId = acq.run.id
  const report = emptyReport()
  try {
    const plan = await dueScanJobs()
    const jobs = plan.jobs.filter((j) => !REPO_DISCOVERY_KINDS.has(j.source.kind) && !LOCAL_ONLY_KINDS.has(j.source.kind))
    for (const s of plan.unroutable) {
      report.notes.push(`Source "${s.label}" (kind: ${s.kind}) has no collector and was skipped.`)
    }
    report.notes.push(`content collection: ${jobs.length} due source(s): ${jobs.map((j) => j.source.label).join(", ") || "none"}`)

    let published = false
    const publishManaged = async (r: typeof report) => {
      published = true
      const res = await publishCurrentSnapshot([...MANAGED_TYPES])
      ;(r as { publish?: unknown }).publish = res
      r.notes.push(`${publishNote(res)} [scoped: ${MANAGED_TYPES.join(", ")}]`)
    }

    const { dirty } = await runPipelineOrchestrator(report as never, (r) => runPipeline(runId, jobs, r), {
      // Never Tier 2 here, even if a repo was stored: see point 2 above.
      tier2: async (r) => {
        const repos = (report.added as Record<string, number>).oss ?? 0
        r.notes.push(repos > 0
          ? `corpus intelligence skipped: ${repos} new repo(s) stored, published by the weekly refresh-github run`
          : "corpus intelligence skipped: no repository changes")
      },
      tier3: (r) => publishManaged(r as never),
    })
    // A clean run still reconciles: the export is tiny and an unchanged snapshot
    // is a no-op at the publisher, so this only commits when Git has drifted.
    if (!published) await publishManaged(report)

    await finishRun(runId, { status: "done", dirty, report: report as never })
    for (const n of report.notes) console.log(`  ${n}`)
    for (const e of report.errors) console.log(`  ! ${e}`)
    console.log(`✓ content collection: added ${JSON.stringify(report.added)}, removed ${JSON.stringify(report.removed)}`)
    process.exit(0)
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err)
    await finishRun(runId, { status: "failed", dirty: false, report: { ...report, errors: [...report.errors, msg] } as never })
    console.error(`✗ content collection failed: ${msg}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(`✗ run-content-collection: uncaught error: ${(err as Error)?.message ?? err}`)
  process.exit(1)
})
