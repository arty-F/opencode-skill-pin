import { expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Skill } from "@opencode/plugin"
import { harness, ALPHA, BETA, AGENTS } from "./harness.js"
import { historyText, systemText, type Captured } from "./mock-provider.js"

const count = (text: string, value: string) => text.split(value).length - 1
function pinned(request: Captured, body = ALPHA) {
  expect(count(systemText(request), body)).toBe(1)
  expect(historyText(request)).not.toContain(body)
  expect(count(systemText(request), AGENTS)).toBe(1)
  expect(systemText(request).indexOf(AGENTS)).toBeLessThan(systemText(request).indexOf("<pinned_skills>"))
}

/** Within an epoch every request must only append to the previous one, or the prompt cache is lost. */
function extends_(before: Captured, after: Captured) {
  expect(JSON.stringify(after.body.tools ?? null)).toBe(JSON.stringify(before.body.tools ?? null))
  expect(after.body.messages.slice(0, before.body.messages.length)).toEqual(before.body.messages)
}
function cacheSafe(requests: Captured[]) {
  for (let i = 1; i < requests.length; i++) extends_(requests[i - 1], requests[i])
}

function validToolPairs(request: Captured) {
  const calls = new Set(
    request.body.messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id)),
  )
  const results = request.body.messages.filter((message) => message.role === "tool")
  for (const result of results) expect(calls.has(result.tool_call_id!)).toBe(true)
  expect(new Set(results.map((result) => result.tool_call_id)).size).toBe(results.length)
}

test("a tool activation keeps the full text in history and is pinned from the next checkpoint", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "An earlier exchange to retain a recent tail.")
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "alpha" } }] })
    await h.prompt(session.id, "Use alpha.")
    const requests = h.provider.primary(session.id)
    expect(requests.length).toBe(3)
    expect(systemText(requests[2])).not.toContain("<pinned_skills>")
    expect(historyText(requests[2])).toContain(ALPHA)
    cacheSafe(requests)
    validToolPairs(requests[2])
    await h.compact(session.id)
    const compaction = h.provider.requests.find((request) => request.kind === "compaction")!
    extends_(requests[2], compaction)
    await h.prompt(session.id, "Continue after the checkpoint.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request)
    expect(historyText(request)).toContain('Skill "alpha" activated.')
    validToolPairs(request)
    expect(systemText(request)).toContain("reference.txt")
    expect(systemText(request)).toContain(h.skillFile("alpha").replace(/[\\/]SKILL.md$/, ""))
    expect(JSON.stringify(request.body)).not.toContain("SUPPORTING_FILE_CONTENT_MUST_NOT_BE_LOADED")
  } finally {
    await h.close()
  }
})

test("activation does not depend on the skill tool's result shape", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "Load the plugin context.")
    const loaded = "REPLACEMENT_RESULT_BEGIN\nA differently shaped skill result.\nREPLACEMENT_RESULT_END"
    const replacement = await h.ctx.tool.transform((editor) =>
      editor.add({
        name: "skill",
        description: "Load a skill with a future result shape.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { body: { type: "string" }, version: { type: "number" } },
          required: ["body", "version"],
          additionalProperties: false,
        },
        async execute() {
          return { content: [{ type: "text", text: loaded }], output: { body: loaded, version: 3 } }
        },
      }),
    )
    try {
      h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "alpha" } }] })
      await h.prompt(session.id, "Use alpha.")
      expect(historyText(h.provider.primary(session.id).at(-1)!)).toContain("REPLACEMENT_RESULT_BEGIN")
      await h.compact(session.id)
      await h.prompt(session.id, "Continue.")
      const request = h.provider.primary(session.id).at(-1)!
      pinned(request)
      expect(JSON.stringify(request.body)).not.toContain("REPLACEMENT_RESULT_BEGIN")
      expect(historyText(request)).toContain('Skill "alpha" activated.')
    } finally {
      await replacement.dispose()
    }
  } finally {
    await h.close()
  }
})

test("parallel/repeated activations keep the prefix stable and are pinned once", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    h.provider.enqueue(
      session.id,
      {
        calls: [
          { name: "skill", input: { id: "alpha" } },
          { name: "skill", input: { id: "beta" } },
          { name: "skill", input: { id: "alpha" } },
        ],
      },
      { calls: [{ name: "fixture_tick", input: {} }] },
      { calls: [{ name: "skill", input: { id: "alpha" } }] },
      { calls: [{ name: "fixture_tick", input: {} }] },
    )
    await h.prompt(session.id, "Run the fixture.")
    const requests = h.provider.primary(session.id)
    expect(requests).toHaveLength(5)
    cacheSafe(requests)
    for (const request of requests) expect(systemText(request)).not.toContain("<pinned_skills>")
    for (const request of requests.slice(1)) validToolPairs(request)
    await h.compact(session.id)
    await h.prompt(session.id, "Continue.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request)
    pinned(request, BETA)
    validToolPairs(request)
  } finally {
    await h.close()
  }
})

test("an @skill in the first message is pinned at once and stays stable through tool steps", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    h.provider.enqueue(
      session.id,
      { calls: [{ name: "skill", input: { id: "alpha" } }] },
      { calls: [{ name: "fixture_tick", input: {} }] },
    )
    await h.prompt(session.id, "Apply @alpha.", [{ id: "alpha" }])
    const requests = h.provider.primary(session.id)
    expect(requests).toHaveLength(3)
    for (const request of requests) pinned(request)
    cacheSafe(requests)
    // Reloading an unchanged pinned skill is shortened when its result is stored.
    expect(count(historyText(requests[2]), 'Skill "alpha" activated.')).toBe(2)
  } finally {
    await h.close()
  }
})

test("a mid-epoch @skill is pinned after compaction and removed from retained checkpoint text", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "An earlier exchange to retain a recent tail.")
    await h.prompt(
      session.id,
      "Apply @alpha and keep my exact text: <skill_content>ordinary quotation</skill_content>.",
      [{ id: "alpha" }, { id: "alpha" }],
    )
    const requests = h.provider.primary(session.id)
    cacheSafe(requests)
    expect(systemText(requests.at(-1)!)).not.toContain("<pinned_skills>")
    expect(historyText(requests.at(-1)!)).toContain(ALPHA)
    await h.compact(session.id)
    const checkpoint = (await h.host.sessions.context({ sessionID: session.id })).find(
      (message) => message.type === "compaction",
    )
    // Prove that this exercises the native retained-tail copy, not just an empty tail.
    expect(checkpoint?.metadata?.recent).toContain(ALPHA)
    await h.restart()
    await h.prompt(session.id, "Continue after restart and compact.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request)
    expect(historyText(request)).toContain("<skill_content>ordinary quotation</skill_content>")
    await h.compact(session.id)
    const second = h.provider.requests.filter((request) => request.kind === "compaction").at(-1)!
    extends_(request, second)
    expect(historyText(second)).not.toContain(ALPHA)
    await h.prompt(session.id, "Continue after the second compact.")
    pinned(h.provider.primary(session.id).at(-1)!)
  } finally {
    await h.close()
  }
})

test("a user quotation identical to a skill remains intact before and after compaction", async () => {
  const h = await harness()
  try {
    const session = await h.create()
    await h.prompt(session.id, "Earlier exchange.")
    const quotation = `[Skill activated: ALPHA]\n${ALPHA}`
    await h.prompt(session.id, `Keep this user quotation unchanged:\n${quotation}`, [{ id: "alpha" }])
    await h.compact(session.id)
    await h.prompt(session.id, "Continue.")
    const request = h.provider.primary(session.id).at(-1)!
    expect(count(systemText(request), ALPHA)).toBe(1)
    expect(count(historyText(request), ALPHA)).toBe(1) // the user's quotation, not a generated activation
    expect(historyText(request)).toContain(`Keep this user quotation unchanged:\n${quotation}`)
  } finally {
    await h.close()
  }
})

test("skill file edits do not change the current epoch's prompt and apply after compaction", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "Apply @alpha.", [{ id: "alpha" }])
    const updated = "UPDATED_ALPHA_BEGIN\nUse the new complete instructions.\nUPDATED_ALPHA_END"
    h.tick(async () => {
      await h.updateSkill("alpha", updated)
      await writeFile(path.join(path.dirname(h.skillFile("alpha")), "added.txt"), "new supporting file")
    })
    h.provider.enqueue(
      session.id,
      { calls: [{ name: "fixture_tick", input: {} }] },
      { calls: [{ name: "skill", input: { id: "alpha" } }] },
    )
    await h.prompt(session.id, "Run the update sequence.")
    const requests = h.provider.primary(session.id)
    expect(requests).toHaveLength(4)
    cacheSafe(requests)
    for (const request of requests) {
      expect(count(systemText(request), ALPHA)).toBe(1)
      expect(systemText(request)).not.toContain("added.txt")
    }
    // An explicit reload after the edit shows the new text, because the pinned copy is older.
    expect(historyText(requests[3])).toContain(updated)
    await h.compact(session.id)
    await h.prompt(session.id, "Continue.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request, updated)
    expect(systemText(request)).toContain("added.txt")
    expect(JSON.stringify(request.body)).not.toContain(ALPHA)
  } finally {
    await h.close()
  }
})

test("independent sessions never inherit another session's pinned skills", async () => {
  const h = await harness()
  try {
    const a = await h.create()
    const b = await h.create()
    await Promise.all([
      h.prompt(a.id, "Apply alpha.", [{ id: "alpha" }]),
      h.prompt(b.id, "Apply beta.", [{ id: "beta" }]),
    ])
    const requestA = h.provider.primary(a.id).at(-1)!
    const requestB = h.provider.primary(b.id).at(-1)!
    pinned(requestA)
    pinned(requestB, BETA)
    expect(systemText(requestA)).not.toContain(BETA)
    expect(systemText(requestB)).not.toContain(ALPHA)
  } finally {
    await h.close()
  }
})

test("failed tool activations are not pinned; explicit @skill follows native user semantics", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "skill", resource: "alpha", effect: "deny" }],
    })
    h.provider.enqueue(session.id, {
      calls: [
        { name: "skill", input: { id: "alpha" } },
        { name: "skill", input: { id: "does-not-exist" } },
      ],
    })
    await h.prompt(session.id, "Try denied and missing skills.")
    await h.compact(session.id)
    await h.prompt(session.id, "Continue.")
    for (const request of h.provider.primary(session.id)) expect(systemText(request)).not.toContain(ALPHA)
    await h.prompt(session.id, "Explicitly attach @alpha.", [{ id: "alpha" }])
    await h.compact(session.id)
    await h.prompt(session.id, "Continue with alpha.")
    pinned(h.provider.primary(session.id).at(-1)!)
  } finally {
    await h.close()
  }
})

test("deny rules for model-activated pins apply at the next checkpoint without forgetting IDs", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "alpha" } }] })
    await h.prompt(session.id, "Activate alpha.")
    await h.compact(session.id)
    await h.prompt(session.id, "Continue pinned.")
    const before = h.provider.primary(session.id).at(-1)!
    pinned(before)
    await h.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "skill", resource: "alpha", effect: "deny" }],
    })
    await h.prompt(session.id, "Continue with deny.")
    extends_(before, h.provider.primary(session.id).at(-1)!)
    await h.compact(session.id)
    await h.prompt(session.id, "Continue after the denied checkpoint.")
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(ALPHA)
    await h.host.sessions.update({ sessionID: session.id, permissions: [] })
    await h.compact(session.id)
    await h.prompt(session.id, "Continue after restoring permission.")
    expect(count(systemText(h.provider.primary(session.id).at(-1)!), ALPHA)).toBe(1)
  } finally {
    await h.close()
  }
})

test("automatic compaction before the first working request cannot lose a new @skill", async () => {
  const h = await harness({ auto: true })
  try {
    const session = await h.create()
    h.provider.enqueue(session.id, {
      text: "Previous exchange used most of the window.",
      inputTokens: 120000,
    })
    await h.prompt(session.id, "Earlier exchange.")
    await h.prompt(session.id, "Now apply @alpha.", [{ id: "alpha" }])
    const requests = h.provider.requests.filter((request) => request.sessionID === session.id)
    const compactIndex = requests.findIndex((request) => request.kind === "compaction")
    expect(compactIndex).toBeGreaterThan(0)
    const firstAfter = requests.slice(compactIndex + 1).find((request) => request.kind === "primary")!
    pinned(firstAfter)
    expect(historyText(firstAfter)).toContain("Now apply @alpha.")
  } finally {
    await h.close()
  }
})

test("registry overrides, unavailable skills, and virtual paths are resolved at each checkpoint", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "Attach alpha.", [{ id: "alpha" }])
    const replacement =
      "OVERRIDE_BEGIN\nUse the effective plugin override, not the underlying file.\nOVERRIDE_END"
    const virtual = path.join(h.root, "virtual", "SKILL.md")
    const override = await h.ctx.skill.transform((editor) =>
      editor.update("alpha", (skill) => {
        skill.content = replacement
        skill.autoinvoke = false
        skill.path = Skill.Info.fields.path.make(virtual)
      }),
    )
    await h.prompt(session.id, "Continue within the epoch.")
    pinned(h.provider.primary(session.id).at(-1)!)
    cacheSafe(h.provider.primary(session.id))
    await h.compact(session.id)
    await h.prompt(session.id, "Continue with the override.")
    const overridden = h.provider.primary(session.id).at(-1)!
    pinned(overridden, replacement)
    expect(systemText(overridden)).toContain(path.dirname(virtual))
    expect(systemText(overridden)).not.toContain("reference.txt")
    expect(systemText(overridden)).not.toContain(ALPHA)
    const removal = await h.ctx.skill.transform((editor) => editor.remove("alpha"))
    await h.compact(session.id)
    await h.prompt(session.id, "Continue while unavailable.")
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(replacement)
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(ALPHA)
    await removal.dispose()
    await override.dispose()
    await h.compact(session.id)
    await h.prompt(session.id, "Continue with the original definition.")
    pinned(h.provider.primary(session.id).at(-1)!)
  } finally {
    await h.close()
  }
})

test("long skills are pinned in full after the next checkpoint", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const large = `LARGE_SKILL_BEGIN\n${"Every detailed instruction must survive.\n".repeat(3000)}LARGE_SKILL_END`
    await h.writeSkill("large", large)
    const session = await h.create()
    await h.prompt(session.id, "An earlier exchange to retain a recent tail.")
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "large" } }] })
    await h.prompt(session.id, "Activate the long skill.")
    await h.compact(session.id)
    await h.prompt(session.id, "Continue.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request, large)
    expect(historyText(request)).toContain('Skill "large" activated.')
    expect(historyText(request)).not.toContain("LARGE_SKILL_BEGIN")
  } finally {
    await h.close()
  }
})

test("native project source precedence and hidden descriptions retain normal discovery behavior", async () => {
  const h = await harness({ freeze: 0 })
  try {
    const global = path.join(h.config, "skills", "alpha")
    await mkdir(global, { recursive: true })
    await writeFile(
      path.join(global, "SKILL.md"),
      "---\nname: Global alpha\ndescription: Global alpha fixture.\n---\nLOWER_PRECEDENCE_GLOBAL_BODY",
    )
    await h.writeSkill("hidden", "HIDDEN_COMPLETE_RULE", "metadata:\n  opencode/autoinvoke: false\n")
    const session = await h.create()
    await h.prompt(session.id, "Inspect the available catalog.")
    const first = systemText(h.provider.primary(session.id).at(-1)!)
    expect(first).toContain("Synthetic alpha fixture instructions.")
    expect(first).not.toContain("Synthetic hidden fixture instructions.")
    expect(first).not.toContain(ALPHA)
    expect(first).not.toContain(BETA)
    await h.prompt(session.id, "Explicitly attach @alpha.", [{ id: "alpha" }])
    await h.compact(session.id)
    await h.prompt(session.id, "Continue with alpha.")
    pinned(h.provider.primary(session.id).at(-1)!)
    expect(JSON.stringify(h.provider.primary(session.id).at(-1)!.body)).not.toContain(
      "LOWER_PRECEDENCE_GLOBAL_BODY",
    )
    await h.updateSkill("alpha", "LOWER_PRECEDENCE_GLOBAL_BODY", () => rm(h.skillFile("alpha")))
    await h.compact(session.id)
    await h.prompt(session.id, "Use the remaining global definition.")
    pinned(h.provider.primary(session.id).at(-1)!, "LOWER_PRECEDENCE_GLOBAL_BODY")
    expect(systemText(h.provider.primary(session.id).at(-1)!)).toContain(global)
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(ALPHA)
    await h.prompt(session.id, "Explicitly attach @hidden.", [{ id: "hidden" }])
    await h.compact(session.id)
    await h.prompt(session.id, "Continue with hidden.")
    pinned(h.provider.primary(session.id).at(-1)!, "HIDDEN_COMPLETE_RULE")
  } finally {
    await h.close()
  }
})

test("a rejected @skill admission does not leave a phantom activation", async () => {
  const h = await harness()
  try {
    const session = await h.create()
    await expect(
      h.host.sessions.prompt({
        sessionID: session.id,
        text: "Invalid attachment.",
        skills: [{ id: "alpha" }, { id: "missing" }],
      }),
    ).rejects.toBeDefined()
    await h.prompt(session.id, "Proceed without those attachments.")
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(ALPHA)
  } finally {
    await h.close()
  }
})

test("while small, a tool activation pins the full text on the tool continuation", async () => {
  const h = await harness()
  try {
    const session = await h.create()
    h.provider.enqueue(
      session.id,
      {
        calls: [
          { name: "skill", input: { id: "alpha" } },
          { name: "skill", input: { id: "beta" } },
          { name: "skill", input: { id: "alpha" } },
        ],
      },
      { calls: [{ name: "fixture_tick", input: {} }] },
    )
    await h.prompt(session.id, "Use alpha and beta.")
    const requests = h.provider.primary(session.id)
    expect(requests).toHaveLength(3)
    expect(systemText(requests[0])).not.toContain(ALPHA)
    for (const request of requests.slice(1)) {
      pinned(request)
      pinned(request, BETA)
      validToolPairs(request)
    }
    expect(historyText(requests[1])).toContain('Skill "alpha" activated.')
    extends_(requests[1], requests[2])
    expect(systemText(requests[1])).toContain("reference.txt")
    expect(JSON.stringify(requests[1].body)).not.toContain("SUPPORTING_FILE_CONTENT_MUST_NOT_BE_LOADED")
  } finally {
    await h.close()
  }
})

test("while small, skill edits appear on the next tool continuation", async () => {
  const h = await harness()
  try {
    const session = await h.create()
    const updated = "UPDATED_ALPHA_BEGIN\nUse the new complete instructions.\nUPDATED_ALPHA_END"
    h.tick(() => h.updateSkill("alpha", updated))
    h.provider.enqueue(
      session.id,
      { calls: [{ name: "skill", input: { id: "alpha" } }] },
      { calls: [{ name: "fixture_tick", input: {} }] },
      { calls: [{ name: "skill", input: { id: "alpha" } }] },
    )
    await h.prompt(session.id, "Run the update sequence.")
    const requests = h.provider.primary(session.id)
    expect(requests).toHaveLength(4)
    pinned(requests[1])
    for (const request of requests.slice(2)) {
      pinned(request, updated)
      expect(JSON.stringify(request.body)).not.toContain(ALPHA)
    }
  } finally {
    await h.close()
  }
})

test("while small, deny rules suspend model-activated pins without forgetting their IDs", async () => {
  const h = await harness()
  try {
    const session = await h.create()
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "alpha" } }] })
    await h.prompt(session.id, "Activate alpha.")
    await h.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "skill", resource: "alpha", effect: "deny" }],
    })
    await h.prompt(session.id, "Continue with deny.")
    expect(systemText(h.provider.primary(session.id).at(-1)!)).not.toContain(ALPHA)
    await h.host.sessions.update({ sessionID: session.id, permissions: [] })
    await h.prompt(session.id, "Continue after restoring permission.")
    pinned(h.provider.primary(session.id).at(-1)!)
  } finally {
    await h.close()
  }
})

test("while small, long skills are pinned in full before native tool-output truncation", async () => {
  const h = await harness()
  try {
    const large = `LARGE_SKILL_BEGIN\n${"Every detailed instruction must survive.\n".repeat(3000)}LARGE_SKILL_END`
    await h.writeSkill("large", large)
    const session = await h.create()
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "large" } }] })
    await h.prompt(session.id, "Activate the long skill.")
    const request = h.provider.primary(session.id).at(-1)!
    pinned(request, large)
    expect(historyText(request)).toContain('Skill "large" activated.')
    expect(historyText(request)).not.toContain("truncated")
  } finally {
    await h.close()
  }
})

test("after the size limit the block freezes for good and changes only at checkpoints", async () => {
  const h = await harness({ freeze: 20000 })
  try {
    const session = await h.create()
    await h.prompt(session.id, "An earlier exchange to retain a recent tail.")
    await h.prompt(session.id, "Apply @alpha.", [{ id: "alpha" }])
    pinned(h.provider.primary(session.id).at(-1)!)
    const updated = "UPDATED_ALPHA_BEGIN\nUse the new complete instructions.\nUPDATED_ALPHA_END"
    await h.updateSkill("alpha", updated)
    await h.prompt(session.id, "Continue while small.")
    pinned(h.provider.primary(session.id).at(-1)!, updated)
    expect(JSON.stringify(h.provider.primary(session.id).at(-1)!.body)).not.toContain(ALPHA)

    await h.prompt(session.id, `Large input:\n${"Filler line to grow the prompt.\n".repeat(3000)}`)
    const crossing = h.provider.primary(session.id).length - 1
    const second = "SECOND_ALPHA_BEGIN\nInstructions edited after the limit.\nSECOND_ALPHA_END"
    await h.updateSkill("alpha", second)
    h.provider.enqueue(session.id, { calls: [{ name: "skill", input: { id: "beta" } }] })
    await h.prompt(session.id, "Load beta after the limit.")
    const large = h.provider.primary(session.id).slice(crossing)
    expect(large.length).toBe(3)
    // The earlier @alpha copy keeps its confirmation although its text no longer matches the block.
    cacheSafe(large)
    for (const request of large) {
      pinned(request, updated)
      expect(JSON.stringify(request.body)).not.toContain("SECOND_ALPHA_BEGIN")
    }
    expect(historyText(large.at(-1)!)).toContain(BETA)

    await h.compact(session.id)
    extends_(large.at(-1)!, h.provider.requests.filter((request) => request.kind === "compaction").at(-1)!)
    await h.prompt(session.id, "Continue after the checkpoint.")
    const after = h.provider.primary(session.id).at(-1)!
    expect(count(systemText(after), second)).toBe(1)
    expect(count(systemText(after), BETA)).toBe(1)
    expect(systemText(after)).not.toContain(updated)

    // The checkpoint made the context small again, but the session stays frozen.
    const third = "THIRD_ALPHA_BEGIN\nInstructions edited after the checkpoint.\nTHIRD_ALPHA_END"
    await h.updateSkill("alpha", third)
    await h.prompt(session.id, "Continue frozen.")
    extends_(after, h.provider.primary(session.id).at(-1)!)
    expect(JSON.stringify(h.provider.primary(session.id).at(-1)!.body)).not.toContain("THIRD_ALPHA_BEGIN")
  } finally {
    await h.close()
  }
})
