/**
 * Which oss rows stay out of the published corpus.
 *
 * The GitHub refresh records three facts on a row and never deletes it:
 *   - githubMissing: "YYYY-MM-DD" - GitHub answered 404 (deleted, or made private).
 *     Cleared again the next time the repo resolves, so a repo that comes back
 *     reappears on its own.
 *   - githubRenamedTo: "owner/name" - GitHub resolved the stored path to a
 *     different repo name (rename or transfer).
 *   - githubArchived: true - the owner archived the repo. It is read-only, so it
 *     is no longer somewhere to contribute. Cleared if it is ever unarchived.
 *
 * Rows stay in Postgres either way: the scanners dedupe against stored hrefs, so
 * deleting a row would let discovery re-add it. Exclusion happens where the
 * corpus is read for publishing (snapshot export) and for cross-repo computation
 * (relationships, graph), so no published page links to an excluded repo.
 *
 * A renamed row is a duplicate when its new name is already present - either as
 * another row's own path, or as the rename target of another row. Among several
 * renamed rows sharing a target with no canonical row, the lexicographically
 * smallest current path wins, so the choice is independent of row order.
 *
 * Pure: no DB, no network. Rules are checked in scripts/check-github-refresh.ts.
 */

type Data = Record<string, unknown>

function repoKey(data: Data): string | null {
  const href = typeof data.href === "string" ? data.href : ""
  const m = href.match(/github\.com\/([^/?#]+)\/([^/?#]+)/i)
  if (!m) return null
  return `${m[1]}/${m[2].replace(/\.git$/i, "")}`.toLowerCase()
}

function renamedTarget(data: Data): string | null {
  const to = data.githubRenamedTo
  return typeof to === "string" && to.includes("/") ? to.toLowerCase() : null
}

/** Indices of rows that must not be published. Order-independent. */
export function excludedRepoIndices(rows: readonly Data[]): Set<number> {
  const excluded = new Set<number>()
  const live = new Set<string>() // own paths of rows that are not missing

  rows.forEach((data, i) => {
    if (data.githubMissing || data.githubArchived === true) {
      excluded.add(i)
      return
    }
    const key = repoKey(data)
    if (key) live.add(key)
  })

  const byTarget = new Map<string, { i: number; key: string }[]>()
  rows.forEach((data, i) => {
    if (excluded.has(i)) return
    const target = renamedTarget(data)
    const key = repoKey(data)
    if (!target || !key || target === key) return
    if (live.has(target)) {
      excluded.add(i)
      return
    }
    const group = byTarget.get(target) ?? []
    group.push({ i, key })
    byTarget.set(target, group)
  })

  for (const group of byTarget.values()) {
    if (group.length < 2) continue
    group.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i))
    for (const { i } of group.slice(1)) excluded.add(i)
  }
  return excluded
}

/** The rows that may be published, in their original order. */
export function publishableRepos<T extends Data>(rows: readonly T[]): T[] {
  const excluded = excludedRepoIndices(rows)
  return excluded.size === 0 ? [...rows] : rows.filter((_, i) => !excluded.has(i))
}
