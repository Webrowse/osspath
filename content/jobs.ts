import rawJobs from "./jobs.json"
import type { EcoTag } from "@/lib/eco-tags"

export type EditorialJob = {
  slug:           string
  company:        string
  company_slug:   string
  role:           string
  href:           string
  note:           string
  tags:           string[]
  topics:         string[]
  ecosystems:     EcoTag[]
  rustMentioned:  boolean
  remoteConfirmed: boolean
  description?:   string
  checkedAt:      string
  expiresAt:      string
}

// Runtime guard: a failed extraction can publish a job row with no role/company
// and a placeholder "job" slug. Those render as blank cards and previously broke
// the search index, so drop them here — the single choke point every consumer uses.
//
// Array fields are normalised too: jobs come from several scanners, and a row
// missing `tags` crashed the static export of /jobs (job-card slices it). One
// malformed record must never be able to fail the whole build.
const asArray = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])
export const JOBS = (rawJobs as unknown as EditorialJob[])
  .filter(j => Boolean(j?.slug) && j.slug !== "job" && Boolean(j?.role) && Boolean(j?.company))
  .map(j => ({ ...j, tags: asArray<string>(j.tags), topics: asArray<string>(j.topics), ecosystems: asArray<EcoTag>(j.ecosystems) }))
