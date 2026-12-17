import { Plugin } from "@opencode/plugin";
import { confirmation, record } from "./types.js";
import { Store } from "./store.js";
import { RecentJournal } from "./recent.js";
import { denied, renderSkill } from "./skills.js";
export default Plugin.define({
    id: "opencode-skill-pin",
    async setup(ctx) {
        const store = new Store(ctx.storage);
        const journal = new RecentJournal(ctx.storage);
        // Serialize same-session journal updates, not independent sessions or individual tools.
        const pending = new Map();
        const serialized = (sessionID, work) => {
            const next = (pending.get(sessionID) ?? Promise.resolve()).catch(() => { }).then(work);
            pending.set(sessionID, next);
            return next.finally(() => {
                if (pending.get(sessionID) === next)
                    pending.delete(sessionID);
            });
        };
        // Pinning depends only on a completed skill call. A skill activated mid-epoch keeps its full
        // result in history until the next checkpoint pins it; only a reload of a skill that this epoch
        // already pins with the same text is shortened. Either way the stored result never changes later.
        let warned = false;
        await ctx.tool.hook("execute.after", async (event) => {
            if (event.tool !== "skill" ||
                event.status !== "completed" ||
                !record(event.input) ||
                typeof event.input.id !== "string")
                return;
            const id = event.input.id;
            await store.activate(event.sessionID, id, "tool");
            const frozen = (await store.snapshot(event.sessionID))?.skills.find((skill) => skill.id === id);
            if (!frozen)
                return;
            const current = (await ctx.skill.list()).data.find((skill) => skill.id === id);
            if (current?.content !== frozen.content)
                return;
            const text = confirmation(id);
            const loaded = contentText(event.result.content);
            const output = replaceText(event.result.output, loaded, text);
            event.result = { ...event.result, content: text, output };
            if (!warned && (loaded === undefined || JSON.stringify(output ?? null).includes(loaded))) {
                warned = true;
                console.warn("opencode-skill-pin: unrecognized skill tool result; the skill is pinned, but its full text may also remain in history.");
            }
        });
        // Explicit @skill prompts can be absorbed into an automatic checkpoint's retained tail
        // before any request shows them. Admission events carry the resolved skills, so the pin
        // and the checkpoint cleanup never depend on seeing that message in history.
        const owned = new Set();
        const admitted = new Map();
        await ctx.session.hook("prompt", (event) => {
            if (event.prompt.skills?.length)
                owned.add(event.messageID);
        });
        const controller = new AbortController();
        const events = (async () => {
            for await (const event of ctx.event.subscribe({
                types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled"],
                signal: controller.signal,
            })) {
                const id = event.data.inboxID;
                if (!owned.delete(id) && !admitted.has(id))
                    continue;
                if (event.type === "session.inbox.enqueued") {
                    const item = event.data.item;
                    if (item.type === "user" && item.payload.skills?.length)
                        admitted.set(id, {
                            sessionID: event.data.sessionID,
                            message: {
                                id,
                                type: "user",
                                text: item.payload.text,
                                skills: item.payload.skills,
                                files: item.payload.files,
                            },
                        });
                    continue;
                }
                const entry = admitted.get(id);
                admitted.delete(id);
                if (event.type !== "session.inbox.delivered" || !entry)
                    continue;
                void serialized(entry.sessionID, async () => {
                    for (const skill of entry.message.skills ?? [])
                        await store.activate(entry.sessionID, skill.id, "user");
                    await journal.admit(entry.sessionID, entry.message);
                }).catch((error) => console.error("opencode-skill-pin: failed to record an admitted @skill", error));
            }
        })().catch((error) => {
            if (!controller.signal.aborted)
                console.error("opencode-skill-pin: admission events stopped", error);
        });
        // The pinned block precedes the whole history in the prompt cache, so it is rendered once per
        // epoch (session start or checkpoint) and replayed verbatim until the next checkpoint. Skill
        // edits, new activations, and permission changes take effect when the cache resets anyway.
        const freeze = async (event, history) => {
            const epoch = history.find((message) => message.type === "compaction" && message.status === "completed")?.id ??
                "root";
            const previous = await store.snapshot(event.sessionID);
            if (previous?.epoch === epoch)
                return previous;
            const [active, catalog, agent, session] = await Promise.all([
                store.active(event.sessionID),
                ctx.skill.list(),
                ctx.agent.get({ agentID: event.agent }),
                ctx.session.get({ sessionID: event.sessionID }),
            ]);
            const rules = [...agent.data.permissions, ...(session.permissions ?? [])];
            const available = new Map(catalog.data.map((skill) => [skill.id, skill]));
            const order = new Set([
                ...(previous?.skills.map((skill) => skill.id) ?? []),
                ...[...active.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
            ]);
            const skills = [];
            const blocks = [];
            for (const id of order) {
                const activation = active.get(id);
                const skill = available.get(id);
                if (!activation || !skill || (!activation.explicit && denied(id, rules)))
                    continue;
                skills.push({ id, content: skill.content });
                blocks.push(await renderSkill(skill));
            }
            const text = blocks.length
                ? [
                    "<pinned_skills>",
                    "These skills are already activated for this session. Follow their full instructions below. Reload only to explicitly reactivate a skill; compaction does not remove these instructions.",
                    ...blocks,
                    "</pinned_skills>",
                ].join("\n\n")
                : "";
            const snapshot = { epoch, skills, text };
            await store.freeze(event.sessionID, snapshot);
            return snapshot;
        };
        // Every request of an epoch, including compaction and keep-alive requests, gets the same system
        // block and the same rewrite of each history message, so the provider's prompt cache stays valid.
        const prepare = (event) => serialized(event.sessionID, async () => {
            const history = await ctx.session.context({ sessionID: event.sessionID });
            const source = new Map(history.map((message) => [message.id, message]));
            const spans = await journal.load(event.sessionID);
            for (const message of history) {
                if (message.type === "user") {
                    for (const skill of message.skills ?? [])
                        await store.activate(event.sessionID, skill.id, "user");
                }
                else if (message.type === "skill") {
                    await store.activate(event.sessionID, message.skill, "user");
                }
            }
            const snapshot = await freeze(event, history);
            const frozen = new Map(snapshot.skills.map((skill) => [skill.id, skill.content.trim()]));
            const pinned = (id, text) => {
                const content = frozen.get(id);
                return content !== undefined && text.includes(content);
            };
            event.messages = event.messages.map((message) => {
                const original = message.id ? source.get(message.id) : undefined;
                if (!original)
                    return message;
                if (original.type === "user") {
                    const loaded = (original.skills ?? []).filter((skill) => skill.text !== undefined);
                    return mapText(message, (text, index) => {
                        const skill = loaded[index];
                        return skill && text === skill.text && pinned(skill.id, text) ? confirmation(skill.id) : text;
                    });
                }
                if (original.type === "skill") {
                    return mapText(message, (text) => text === original.text && pinned(original.skill, text) ? confirmation(original.skill) : text);
                }
                if (original.type === "compaction" &&
                    original.status === "completed" &&
                    typeof original.metadata?.recent === "string") {
                    const recent = original.metadata.recent;
                    const cleaned = journal.clean(recent, original.metadata.keepID, spans, new Set(frozen.keys()));
                    if (cleaned === recent)
                        return message;
                    const suffix = `<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`;
                    return mapText(message, (text) => text.endsWith(suffix)
                        ? text.slice(0, -suffix.length) +
                            `<recent-context>\n${cleaned}\n</recent-context>\n</conversation-checkpoint>`
                        : text);
                }
                return message;
            });
            await journal.remember(event.sessionID, history, spans);
            if (snapshot.text)
                event.system.push({ type: "text", text: snapshot.text });
        });
        await ctx.session.hook("context", prepare);
        await ctx.session.hook("generate", prepare);
        // Compaction requests share the epoch's cached prefix, so they get the same block. They also
        // record activations before the checkpoint hides the messages that carried them.
        await ctx.session.hook("compaction", prepare);
        return async () => {
            controller.abort();
            await events;
        };
    },
});
function mapText(message, replace) {
    return {
        ...message,
        content: message.content.map((part, index) => part.type === "text" ? { ...part, text: replace(part.text, index) } : part),
    };
}
function contentText(content) {
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        return;
    const parts = content.filter((part) => record(part) && part.type === "text" && typeof part.text === "string");
    return parts.length ? parts.map((part) => part.text).join("\n") : undefined;
}
function replaceText(output, loaded, text) {
    if (loaded === undefined)
        return output;
    if (output === loaded)
        return text;
    if (!record(output))
        return output;
    return Object.fromEntries(Object.entries(output).map(([key, value]) => [key, value === loaded ? text : value]));
}
