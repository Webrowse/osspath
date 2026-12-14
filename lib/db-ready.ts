/**
 * Wait for Postgres to accept a connection before a cron job starts work.
 *
 * Neon scales to zero, so the first connection of an unattended run also wakes
 * the compute. From a GitHub runner (US) to the Singapore region, wake-up + TLS
 * occasionally outlasts the pool's connect timeout, and the run failed on its
 * very first query (collect-content, 2026-12-13). A failed attempt costs nothing
 * - the compute is waking either way - so retry a few times with backoff instead
 * of failing the whole run. Anything other than a connection error is rethrown.
 */
import { prisma } from "@/lib/prisma"

const TRANSIENT = /connection (terminated|timeout)|timeout expired|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|Can't reach database/i

export async function waitForDatabase(attempts = 4): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await prisma.$queryRaw`SELECT 1`
      if (i > 1) console.log(`  database ready after ${i} attempt(s)`)
      return
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err)
      if (i >= attempts || !TRANSIENT.test(msg)) throw err
      const delay = 5_000 * i
      console.log(`  database not reachable yet (${msg.split("\n")[0]}); retrying in ${delay / 1000}s`)
      await new Promise((r) => setTimeout(r, delay))
    }
  }
}
