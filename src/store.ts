import type { Context } from "./types.js"
import { record } from "./types.js"

/** The pinned block as last sent: rendered once and replayed verbatim while nothing may change it. */
export type Snapshot = { epoch: string; skills: { id: string; content: string }[]; text: string }
/** Per history message and skill copy: whether it was shown as a confirmation. Fixed once decided. */
export type Decisions = Record<string, boolean[]>

export class Store {
  constructor(private readonly storage: Context["storage"]) {}

  private session(sessionID: string) {
    return `v1/session/${encodeURIComponent(sessionID)}/`
  }

  private prefix(sessionID: string) {
    return `${this.session(sessionID)}active/`
  }

  async activate(sessionID: string, id: string, source: "tool" | "user") {
    // Independent, idempotent keys avoid read/modify/write races between parallel calls.
    // A later tool activation must not erase an explicit user activation.
    await this.storage.set(`${this.prefix(sessionID)}${source}/${encodeURIComponent(id)}`, { id, source })
  }

  async active(sessionID: string): Promise<Map<string, { explicit: boolean }>> {
    const result = new Map<string, { explicit: boolean }>()
    for (const value of await this.scan(this.prefix(sessionID))) {
      if (!record(value) || typeof value.id !== "string") continue
      result.set(value.id, { explicit: value.source === "user" || result.get(value.id)?.explicit === true })
    }
    return result
  }

  async snapshot(sessionID: string): Promise<Snapshot | undefined> {
    const value = await this.storage.get(`${this.session(sessionID)}snapshot`)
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

  async saveSnapshot(sessionID: string, snapshot: Snapshot) {
    await this.storage.set(`${this.session(sessionID)}snapshot`, snapshot)
  }

  /** Once a session is large, its block changes only at checkpoints, for the rest of its life. */
  async frozen(sessionID: string) {
    return (await this.storage.get(`${this.session(sessionID)}frozen`)) === true
  }

  async freeze(sessionID: string) {
    await this.storage.set(`${this.session(sessionID)}frozen`, true)
  }

  /** Skills whose tool result was already shortened and must therefore reach the block. */
  async pending(sessionID: string): Promise<string[]> {
    return (await this.scan(`${this.session(sessionID)}pending/`)).filter(
      (value): value is string => typeof value === "string",
    )
  }

  async addPending(sessionID: string, id: string) {
    await this.storage.set(`${this.session(sessionID)}pending/${encodeURIComponent(id)}`, id)
  }

  async clearPending(sessionID: string, ids: readonly string[]) {
    for (const id of ids)
      await this.storage.remove(`${this.session(sessionID)}pending/${encodeURIComponent(id)}`)
  }

  async decisions(sessionID: string, epoch: string): Promise<Decisions> {
    const value = await this.storage.get(`${this.session(sessionID)}decisions`)
    if (!record(value) || value.epoch !== epoch || !record(value.messages)) return {}
    return value.messages as Decisions
  }

  async saveDecisions(sessionID: string, epoch: string, messages: Decisions) {
    await this.storage.set(`${this.session(sessionID)}decisions`, { epoch, messages })
  }

  private async scan(prefix: string) {
    const values: unknown[] = []
    let after: string | undefined
    do {
      const page = await this.storage.scan({ prefix, after, limit: 100 })
      values.push(...page.entries.map((entry) => entry.value))
      after = page.next
    } while (after)
    return values
  }
}
