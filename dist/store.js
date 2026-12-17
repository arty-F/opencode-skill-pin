import { record } from "./types.js";
export class Store {
    storage;
    constructor(storage) {
        this.storage = storage;
    }
    session(sessionID) {
        return `v1/session/${encodeURIComponent(sessionID)}/`;
    }
    prefix(sessionID) {
        return `${this.session(sessionID)}active/`;
    }
    async activate(sessionID, id, source) {
        // Independent, idempotent keys avoid read/modify/write races between parallel calls.
        // A later tool activation must not erase an explicit user activation.
        await this.storage.set(`${this.prefix(sessionID)}${source}/${encodeURIComponent(id)}`, { id, source });
    }
    async active(sessionID) {
        const result = new Map();
        for (const value of await this.scan(this.prefix(sessionID))) {
            if (!record(value) || typeof value.id !== "string")
                continue;
            result.set(value.id, { explicit: value.source === "user" || result.get(value.id)?.explicit === true });
        }
        return result;
    }
    async snapshot(sessionID) {
        const value = await this.storage.get(`${this.session(sessionID)}snapshot`);
        if (!record(value) ||
            typeof value.epoch !== "string" ||
            typeof value.text !== "string" ||
            !Array.isArray(value.skills) ||
            !value.skills.every((skill) => record(skill) && typeof skill.id === "string" && typeof skill.content === "string"))
            return;
        return value;
    }
    async saveSnapshot(sessionID, snapshot) {
        await this.storage.set(`${this.session(sessionID)}snapshot`, snapshot);
    }
    /** Once a session is large, its block changes only at checkpoints, for the rest of its life. */
    async frozen(sessionID) {
        return (await this.storage.get(`${this.session(sessionID)}frozen`)) === true;
    }
    async freeze(sessionID) {
        await this.storage.set(`${this.session(sessionID)}frozen`, true);
    }
    /** Skills whose tool result was already shortened and must therefore reach the block. */
    async pending(sessionID) {
        return (await this.scan(`${this.session(sessionID)}pending/`)).filter((value) => typeof value === "string");
    }
    async addPending(sessionID, id) {
        await this.storage.set(`${this.session(sessionID)}pending/${encodeURIComponent(id)}`, id);
    }
    async clearPending(sessionID, ids) {
        for (const id of ids)
            await this.storage.remove(`${this.session(sessionID)}pending/${encodeURIComponent(id)}`);
    }
    async decisions(sessionID, epoch) {
        const value = await this.storage.get(`${this.session(sessionID)}decisions`);
        if (!record(value) || value.epoch !== epoch || !record(value.messages))
            return {};
        return value.messages;
    }
    async saveDecisions(sessionID, epoch, messages) {
        await this.storage.set(`${this.session(sessionID)}decisions`, { epoch, messages });
    }
    async scan(prefix) {
        const values = [];
        let after;
        do {
            const page = await this.storage.scan({ prefix, after, limit: 100 });
            values.push(...page.entries.map((entry) => entry.value));
            after = page.next;
        } while (after);
        return values;
    }
}
