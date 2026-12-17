import type { Context } from "./types.js"
import { record } from "./types.js"

/** Pinned skills frozen for one context epoch: from session start or a checkpoint to the next one. */
export type Snapshot = { epoch: string; skills: { id: string; content: string }[]; text: string }

export class Store {
  constructor(private readonly storage: Context["storage"]) {}

  private prefix(sessionID: string) {
    return `v1/session/${encodeURIComponent(sessionID)}/active/`
  }

  async activate(sessionID: string, id: string, source: "tool" | "user") {
    // Independent, idempotent keys avoid read/modify/write races between parallel calls.
    // A later tool activation must not erase an explicit user activation.
    await this.storage.set(`${this.prefix(sessionID)}${source}/${encodeURIComponent(id)}`, { id, source })
  }

  async active(sessionID: string): Promise<Map<string, { explicit: boolean }>> {
    const result = new Map<string, { explicit: boolean }>()
    let after: string | undefined
    do {
      const page = await this.storage.scan({ prefix: this.prefix(sessionID), after, limit: 100 })
      for (const { value } of page.entries) {
        if (!record(value) || typeof value.id !== "string") continue
        result.set(value.id, { explicit: value.source === "user" || result.get(value.id)?.explicit === true })
      }
      after = page.next
    } while (after)
    return result
  }

  async snapshot(sessionID: string): Promise<Snapshot | undefined> {
    const value = await this.storage.get(this.snapshotKey(sessionID))
    if (
      !record(value) ||
      typeof value.epoch !== "string" ||
      typeof value.text !== "string" ||
      !Array.isArray(value.skills) ||
      !value.skills.every(
        (skill) => record(skill) && typeof skill.id === "string" && typeof skill.content === "string",
      )
    )
      return
    return value as Snapshot
  }

  async freeze(sessionID: string, snapshot: Snapshot) {
    await this.storage.set(this.snapshotKey(sessionID), snapshot)
  }

  private snapshotKey(sessionID: string) {
    return `v1/session/${encodeURIComponent(sessionID)}/snapshot`
  }
}
