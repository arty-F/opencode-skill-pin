import type { Context } from "./types.js";
/** The pinned block as last sent: rendered once and replayed verbatim while nothing may change it. */
export type Snapshot = {
    epoch: string;
    skills: {
        id: string;
        content: string;
    }[];
    text: string;
};
/** Per history message and skill copy: whether it was shown as a confirmation. Fixed once decided. */
export type Decisions = Record<string, boolean[]>;
export declare class Store {
    private readonly storage;
    constructor(storage: Context["storage"]);
    private session;
    private prefix;
    activate(sessionID: string, id: string, source: "tool" | "user"): Promise<void>;
    active(sessionID: string): Promise<Map<string, {
        explicit: boolean;
    }>>;
    snapshot(sessionID: string): Promise<Snapshot | undefined>;
    saveSnapshot(sessionID: string, snapshot: Snapshot): Promise<void>;
    /** Once a session is large, its block changes only at checkpoints, for the rest of its life. */
    frozen(sessionID: string): Promise<boolean>;
    freeze(sessionID: string): Promise<void>;
    /** Skills whose tool result was already shortened and must therefore reach the block. */
    pending(sessionID: string): Promise<string[]>;
    addPending(sessionID: string, id: string): Promise<void>;
    clearPending(sessionID: string, ids: readonly string[]): Promise<void>;
    decisions(sessionID: string, epoch: string): Promise<Decisions>;
    saveDecisions(sessionID: string, epoch: string, messages: Decisions): Promise<void>;
    private scan;
}
