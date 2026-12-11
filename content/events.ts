import rawEvents from "./events.json"

export type EcosystemEvent = {
  day: string
  month: string
  year?: string
  title: string
  meta: string
  href: string
  recurring?: boolean
  checkedAt: string
  expiresAt?: string
  kind?: "Conference" | "Workshop" | "Meetup"
  startDate?: string
  endDate?: string
}

export const EVENTS = rawEvents as EcosystemEvent[]
