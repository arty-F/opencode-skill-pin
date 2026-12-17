import { createHash } from "node:crypto"
import type { Context, History, StoredMessage } from "./types.js"
import { confirmation, record } from "./types.js"

// Version-specific adapter for OpenCode's public checkpoint text representation (unchanged 2.2.5-2.5.1).
// Keep this in sync with core/session/recent-text.ts when adding compatibility versions.
// Only lengths, hashes, and generated-text replacements are persisted, never user text.
/** A generated skill copy at [start, end) of a message's checkpoint text. */
type Edit = { start: number; end: number; text: string; skill: string }
/** `prefix`/`replacement` are the pre-`edits` format, kept so existing journals still clean. */
type Span = { id: string; length: number; hash: string; prefix: number; replacement: string; edits?: Edit[] }
/** An admitted user prompt that can join a checkpoint's retained tail before any request shows it. */
export type AdmittedUser = Pick<
  Extract<StoredMessage, { type: "user" }>,
  "id" | "type" | "text" | "skills" | "files"
>
type RecentMessage = StoredMessage | AdmittedUser
type Line = { text: string; skill?: string }
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
const clip = (value: string) => {
  const chars = Array.from(value)
  return chars.length <= 1250 ? value : `${chars.slice(0, 1250).join("")}\n[truncated]`
}

function lines(message: RecentMessage): Line[] {
  switch (message.type) {
    case "user":
      return [
        ...(message.skills ?? []).flatMap((skill) =>
          skill.text === undefined
            ? []
            : [{ text: `[Skill activated: ${skill.name}]\n${skill.text}`, skill: skill.id }],
        ),
        { text: `[User]: ${message.text}` },
        ...(message.files ?? []).map((file) => ({
          text: `[Attached ${file.mime}: ${file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")}]`,
        })),
      ]
    case "skill":
      return [{ text: `[Skill activated: ${message.name}]\n${message.text}`, skill: message.skill }]
    case "synthetic":
      return [{ text: `[Synthetic context]: ${message.text}` }]
    case "location-switched":
      return [{ text: `[User]: The working directory has been changed to ${message.location.directory}.` }]
    case "shell":
      return message.metadata?.background === true
        ? [{ text: "" }]
        : [{ text: `[Shell]: ${message.command}\n${clip(message.output?.output ?? "")}` }]
    case "assistant":
      return message.content.flatMap((part): Line[] => {
        if (part.type === "text") return [{ text: `[Assistant]: ${part.text}` }]
        if (part.type === "reasoning") return []
        const input =
          typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
        const call = { text: `[Assistant tool call]: ${part.name}(${input})` }
        if (part.state.status === "error")
          return [call, { text: `[Tool error]: ${part.state.error.message}` }]
        if (part.state.status !== "completed") return [call]
        const output = part.state.content
          .map((item) =>
            item.type === "text"
              ? item.text
              : `[Attached ${item.mime}${item.name === undefined ? "" : `: ${item.name}`}]`,
          )
          .join("\n")
        const skill =
          part.name === "skill" && record(part.state.input) && typeof part.state.input.id === "string"
            ? part.state.input.id
            : undefined
        return [call, { text: `[Tool result]: ${clip(output)}`, skill }]
      })
    default:
      return []
  }
}

export const recentText = (message: RecentMessage) =>
  lines(message)
    .map((line) => line.text)
    .join("\n")

function span(message: RecentMessage): Span | undefined {
  const parts = lines(message)
  const text = parts.map((line) => line.text).join("\n")
  if (!text) return
  const edits: Edit[] = []
  let offset = 0
  for (const line of parts) {
    if (line.skill !== undefined) {
      const edit = { start: offset, end: offset + line.text.length, skill: line.skill }
      if (message.type === "user")
        edits.push({ ...edit, end: edit.end + 1, text: `${confirmation(line.skill)}\n` })
      else if (message.type === "skill") edits.push({ ...edit, text: confirmation(line.skill) })
      else edits.push({ ...edit, text: `[Tool result]: ${confirmation(line.skill)}` })
    }
    offset += line.text.length + 1
  }
  return { id: message.id, length: text.length, hash: hash(text), prefix: 0, replacement: "", edits }
}

function isSpan(value: unknown): value is Span {
  return (
    record(value) &&
    typeof value.id === "string" &&
    typeof value.hash === "string" &&
    typeof value.length === "number" &&
    typeof value.prefix === "number" &&
    typeof value.replacement === "string" &&
    (value.edits === undefined || Array.isArray(value.edits))
  )
}

export class RecentJournal {
  constructor(private readonly storage: Context["storage"]) {}

  async load(sessionID: string): Promise<Span[]> {
    const value = await this.storage.get(this.key(sessionID))
    return Array.isArray(value) ? value.filter(isSpan) : []
  }

  /** Replace generated copies of skills that the current epoch pins with confirmations. */
  clean(recent: string, keepID: unknown, spans: Span[], pinned: ReadonlySet<string>) {
    if (typeof keepID !== "string") return recent
    const start = spans.findIndex((item) => item.id === keepID)
    if (start < 0) return recent
    let offset = 0
    const edits: { start: number; end: number; text: string }[] = []
    for (const item of spans.slice(start)) {
      const text = recent.slice(offset, offset + item.length)
      // Never guess at boundaries or strip skill-looking text authored by the user.
      if (hash(text) !== item.hash) break
      const own: { start: number; end: number; text: string; skill?: string }[] =
        item.edits ?? (item.prefix ? [{ start: 0, end: item.prefix, text: item.replacement }] : [])
      for (const edit of own)
        if (edit.skill === undefined || pinned.has(edit.skill))
          edits.push({ start: offset + edit.start, end: offset + edit.end, text: edit.text })
      offset += item.length
      if (offset === recent.length) break
      if (recent.slice(offset, offset + 2) !== "\n\n") break
      offset += 2
    }
    for (const edit of edits.reverse())
      recent = recent.slice(0, edit.start) + edit.text + recent.slice(edit.end)
    return recent
  }

  async remember(sessionID: string, history: History, previous: Span[]) {
    // Retain only the current checkpoint's range plus new messages, including
    // tool-driven continuations, without copying transcripts.
    const checkpoint = history.find(
      (message) => message.type === "compaction" && message.status === "completed",
    )
    const keepID = checkpoint?.metadata?.keepID
    const index = previous.findIndex((item) => item.id === keepID)
    const retained = checkpoint ? (index < 0 ? [] : previous.slice(index)) : previous
    const entries = new Map(retained.map((item) => [item.id, item]))
    for (const message of history) {
      const item = span(message)
      if (item) entries.set(item.id, item)
    }
    const next = [...entries.values()]
    if (JSON.stringify(next) !== JSON.stringify(previous)) await this.storage.set(this.key(sessionID), next)
  }

  async admit(sessionID: string, message: AdmittedUser) {
    const item = span(message)
    if (!item) return
    const previous = await this.load(sessionID)
    if (previous.some((entry) => entry.id === item.id)) return
    await this.storage.set(this.key(sessionID), [...previous, item])
  }

  private key(sessionID: string) {
    return `v1/session/${encodeURIComponent(sessionID)}/recent`
  }
}
