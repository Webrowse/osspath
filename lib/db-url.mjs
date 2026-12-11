// Normalises DATABASE_URL's sslmode before it reaches pg.
//
// pg-connection-string currently treats sslmode=prefer|require|verify-ca as
// verify-full, warns that a future major will switch to libpq semantics (where
// `require` skips certificate verification), and asks callers to pick one.
// Rewriting those modes to verify-full keeps today's behaviour and silences the
// warning without editing the DATABASE_URL secret. An explicit
// uselibpqcompat=true or any other sslmode is left untouched.

const ALIASED_TO_VERIFY_FULL = new Set(["prefer", "require", "verify-ca"])

/**
 * @param {string | undefined} raw
 * @returns {string | undefined}
 */
export function normalizeDatabaseUrl(raw) {
  if (!raw) return raw
  let url
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  if (url.searchParams.get("uselibpqcompat") === "true") return raw
  const mode = url.searchParams.get("sslmode")
  if (!mode || !ALIASED_TO_VERIFY_FULL.has(mode)) return raw
  url.searchParams.set("sslmode", "verify-full")
  return url.toString()
}
