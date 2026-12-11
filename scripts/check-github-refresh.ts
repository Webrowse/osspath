/**
 * Guard for the GitHub refresh selection gate and merge (lib/pipeline/refresh-github).
 * Pure functions, no DB and no network. Run: tsx scripts/check-github-refresh.ts
 */
import {
  needsGithubRefresh, repoPathFromHref, computeActivityTier, applyGithubData, hasRefreshChange,
  markGithubMissing, GITHUB_REFRESH_MAX_AGE_DAYS as MAX_AGE,
} from "@/lib/pipeline/refresh-github"
import { excludedRepoIndices, publishableRepos } from "@/lib/pipeline/repo-exclusion"

let failed = 0
function assert(label: string, cond: boolean) { if (!cond) { console.error(`x ${label}`); failed++ } }

const now = Date.parse("2026-08-05T00:00:00Z")
const daysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString().slice(0, 10)

// ── Selection gate ───────────────────────────────────────────────────────────
assert("never checked -> refresh", needsGithubRefresh({}, now) === true)
assert("empty watermark -> refresh", needsGithubRefresh({ githubCheckedAt: "" }, now) === true)
assert("garbage watermark -> refresh", needsGithubRefresh({ githubCheckedAt: "not-a-date" }, now) === true)
assert("non-string watermark -> refresh", needsGithubRefresh({ githubCheckedAt: 12345 }, now) === true)
assert("checked today -> skip", needsGithubRefresh({ githubCheckedAt: daysAgo(0) }, now) === false)
assert("checked 1d ago -> skip", needsGithubRefresh({ githubCheckedAt: daysAgo(1) }, now) === false)
assert(`checked ${MAX_AGE}d ago -> refresh`, needsGithubRefresh({ githubCheckedAt: daysAgo(MAX_AGE) }, now) === true)
assert("checked 30d ago -> refresh", needsGithubRefresh({ githubCheckedAt: daysAgo(30) }, now) === true)

// ── href parsing ─────────────────────────────────────────────────────────────
assert("plain repo url", repoPathFromHref("https://github.com/tokio-rs/axum") === "tokio-rs/axum")
assert("trailing path ignored", repoPathFromHref("https://github.com/tokio-rs/axum/tree/main") === "tokio-rs/axum")
assert("query ignored", repoPathFromHref("https://github.com/tokio-rs/axum?tab=readme") === "tokio-rs/axum")
assert("owner-only -> null", repoPathFromHref("https://github.com/tokio-rs") === null)
assert("non-github -> null", repoPathFromHref("https://gitlab.com/a/b") === null)
assert("empty -> null", repoPathFromHref("") === null)

// ── Activity tier ────────────────────────────────────────────────────────────
assert("no pushedAt -> dormant", computeActivityTier(null) === "dormant")
assert("pushed today -> active", computeActivityTier(new Date().toISOString()) === "active")
assert("pushed 60d -> maintenance", computeActivityTier(new Date(Date.now() - 60 * 86_400_000).toISOString()) === "maintenance")
assert("pushed 200d -> dormant", computeActivityTier(new Date(Date.now() - 200 * 86_400_000).toISOString()) === "dormant")

// ── Merge preserves existing values when GitHub omits a field ────────────────
const before: Record<string, unknown> = { href: "https://github.com/a/b", stars: 10, forks: 2, openIssuesCount: 1, language: "Rust", license: "MIT", pushedAt: "2026-01-01T00:00:00Z", activityTier: "dormant" }
const merged = applyGithubData(before, { stargazers_count: 99 }, "2026-08-05")
assert("stars updated", merged.stars === 99)
assert("forks preserved when absent", merged.forks === 2)
assert("language preserved when absent", merged.language === "Rust")
assert("license preserved when absent", merged.license === "MIT")
assert("pushedAt preserved when absent", merged.pushedAt === "2026-01-01T00:00:00Z")
assert("watermark stamped", merged.githubCheckedAt === "2026-08-05")

// GitHub explicitly clearing a license comes through as null, not a preserved stale value.
const cleared = applyGithubData(before, { stargazers_count: 10, license: { spdx_id: null } }, "2026-08-05")
assert("explicit null license falls back", cleared.license === "MIT")

// ── Dirty detection: the watermark alone must never make a run dirty ─────────
const sameData = applyGithubData(before, { stargazers_count: 10, forks_count: 2, open_issues_count: 1, language: "Rust", license: { spdx_id: "MIT" }, pushed_at: "2026-01-01T00:00:00Z" }, "2026-08-05")
assert("identical fields -> not dirty", hasRefreshChange(before, sameData) === false)
assert("watermark differs but fields same -> not dirty", sameData.githubCheckedAt !== before.githubCheckedAt && hasRefreshChange(before, sameData) === false)
assert("star change -> dirty", hasRefreshChange(before, merged) === true)

// ── Missing upstream (404) ───────────────────────────────────────────────────
const missing = markGithubMissing(before, "2026-08-05")
assert("404 flags githubMissing", missing.githubMissing === "2026-08-05")
assert("404 stamps watermark", missing.githubCheckedAt === "2026-08-05")
assert("newly missing -> dirty", hasRefreshChange(before, missing) === true)
const missingAgain = markGithubMissing(missing, "2026-08-12")
assert("repeat 404 keeps first-seen date", missingAgain.githubMissing === "2026-08-05")
assert("repeat 404 -> not dirty", hasRefreshChange(missing, missingAgain) === false)
const back = applyGithubData(missing, { full_name: "a/b", stargazers_count: 10 }, "2026-08-19")
assert("repo resolves again -> flag cleared", !("githubMissing" in back))
assert("repo returning -> dirty", hasRefreshChange(missing, back) === true)

// ── Renames ──────────────────────────────────────────────────────────────────
const moved = applyGithubData(before, { full_name: "new-org/b2", stargazers_count: 10 }, "2026-08-05")
assert("rename recorded", moved.githubRenamedTo === "new-org/b2")
assert("new rename -> dirty", hasRefreshChange(before, moved) === true)
const caseOnly = applyGithubData(before, { full_name: "A/B", stargazers_count: 10 }, "2026-08-05")
assert("case-only difference is not a rename", !("githubRenamedTo" in caseOnly))
const unmoved = applyGithubData(moved, { full_name: "a/b", stargazers_count: 10 }, "2026-08-05")
assert("stale rename cleared", !("githubRenamedTo" in unmoved))

// ── Exclusion from the published corpus ──────────────────────────────────────
const gh = (p: string, extra: Record<string, unknown> = {}) => ({ href: `https://github.com/${p}`, ...extra })
const corpus = [
  gh("keep/plain"),                                          // 0 kept
  gh("gone/repo", { githubMissing: "2026-08-05" }),          // 1 missing
  gh("meta/buck2"),                                          // 2 canonical row
  gh("facebook/buck2", { githubRenamedTo: "meta/buck2" }),   // 3 dup of 2
  gh("old/x", { githubRenamedTo: "New/X" }),                 // 4 renamed, no dup -> kept
  gh("fast/mea", { githubRenamedTo: "apache/asyncband" }),   // 5 dup of 6 (6 sorts first)
  gh("fast/asyncband", { githubRenamedTo: "apache/asyncband" }), // 6 kept
  gh("live/target", { githubMissing: "2026-08-05" }),        // 7 missing canonical
  gh("old/target", { githubRenamedTo: "live/target" }),      // 8 kept: canonical is missing
]
const ex = excludedRepoIndices(corpus)
assert("plain repo kept", !ex.has(0))
assert("missing repo excluded", ex.has(1))
assert("canonical row kept", !ex.has(2))
assert("renamed duplicate of existing row excluded", ex.has(3))
assert("renamed without duplicate kept", !ex.has(4))
assert("shared target: one survivor, order-independent", ex.has(5) && !ex.has(6))
assert("shared target: same result reversed", (() => { const r = excludedRepoIndices([...corpus].reverse()); return r.has(corpus.length - 1 - 5) && !r.has(corpus.length - 1 - 6) })())
assert("renamed onto a missing row is kept", ex.has(7) && !ex.has(8))
assert("publishableRepos keeps order", publishableRepos(corpus).map((r) => r.href).join() === [0, 2, 4, 6, 8].map((i) => corpus[i].href).join())

// ── Archived ─────────────────────────────────────────────────────────────────
const arch = applyGithubData(before, { full_name: "a/b", stargazers_count: 10, archived: true }, "2026-08-05")
assert("archived recorded", arch.githubArchived === true)
assert("newly archived -> dirty", hasRefreshChange(before, arch) === true)
const unarch = applyGithubData(arch, { full_name: "a/b", stargazers_count: 10, archived: false }, "2026-08-12")
assert("unarchived clears flag", !("githubArchived" in unarch))
assert("archived repo excluded", excludedRepoIndices([gh("x/y", { githubArchived: true }), gh("x/z")]).has(0))
assert("non-archived kept", !excludedRepoIndices([gh("x/y", { githubArchived: true }), gh("x/z")]).has(1))

if (failed > 0) {
  console.error(`\n✗ ${failed} github-refresh assertion(s) failed`)
  process.exit(1)
}
console.log("✓ github-refresh: selection gate, href parsing, tier, merge, dirty detection, missing/rename/archived flags and exclusion all correct")
