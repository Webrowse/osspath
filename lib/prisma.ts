import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { normalizeDatabaseUrl } from "./db-url.mjs"

function createPrismaClient() {
  const connectionString = normalizeDatabaseUrl(process.env.DATABASE_URL)!
  const adapter = new PrismaPg({
    connectionString,
    connectionTimeoutMillis: 15_000, // covers a Neon cold start from a distant runner
    idleTimeoutMillis: 30_000,       // release idle connections after 30s
    max: 5,                          // only the local admin holds a pool
  })
  return new PrismaClient({ adapter })
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

export const prisma =
  globalForPrisma.prisma ?? createPrismaClient()

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma
