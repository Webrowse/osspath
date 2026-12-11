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
 *      reads the whole oss corpus out of Neon three times to do it.
 *   3. Tier 3 publishes only the content types this run changed (a scoped
 *      snapshot), so unchanged files - oss above all - are never re-read.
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
  const { runCorpusIntelligence } = await import("@/lib/pipeline/corpus")
  const { runExports } = await import("@/lib/pipeline/exports")
  type ContentType = import("@/lib/admin/types").ContentType

  const acq = await acquireRun()
  if (!acq.acquired) {
    console.log(`Skipped: run ${acq.active.id} already active (status=${acq.active.status})`)
    process.exit(0)
  }

  const runId = acq.run.id
  const report = emptyReport()
  try {
    const plan = await dueScanJobs()
    const jobs = plan.jobs.filter((j) => !REPO_DISCOVERY_KINDS.has(j.source.kind))
    for (const s of plan.unroutable) {
      report.notes.push(`Source "${s.label}" (kind: ${s.kind}) has no collector and was skipped.`)
    }
    report.notes.push(`content collection: ${jobs.length} due source(s): ${jobs.map((j) => j.source.label).join(", ") || "none"}`)

    const changedTypes = (): ContentType[] => {
      const types = new Set<ContentType>()
      for (const [t, n] of Object.entries(report.added)) if ((n as number) > 0) types.add(t as ContentType)
      for (const [t, n] of Object.entries(report.removed)) if ((n as number) > 0) types.add(t as ContentType)
      return [...types]
    }

    const { dirty } = await runPipelineOrchestrator(report as never, (r) => runPipeline(runId, jobs, r), {
      // Defensive: should repos ever change here, fall back to the full tiers so
      // relationships, graph and search index stay consistent with the corpus.
      tier2: async (r) => {
        if (changedTypes().includes("oss")) await runCorpusIntelligence(r)
        else r.notes.push("corpus intelligence skipped: no repository changes")
      },
      tier3: async (r) => {
        const types = changedTypes()
        if (types.includes("oss")) return runExports(r)
        r.publish = await publishCurrentSnapshot(types)
        r.notes.push(`${publishNote(r.publish)} [scoped: ${types.join(", ")}]`)
      },
    })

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
