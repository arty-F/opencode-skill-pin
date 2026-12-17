import type { Context } from "./types.js";
/** Pinned skills frozen for one context epoch: from session start or a checkpoint to the next one. */
export type Snapshot = {
    epoch: string;
    skills: {
        id: string;
        content: string;
    }[];
    text: string;
};
export declare class Store {
    private readonly storage;
    constructor(storage: Context["storage"]);
    private prefix;
    activate(sessionID: string, id: string, source: "tool" | "user"): Promise<void>;
    active(sessionID: string): Promise<Map<string, {
        explicit: boolean;
    }>>;
    snapshot(sessionID: string): Promise<Snapshot | undefined>;
    freeze(sessionID: string, snapshot: Snapshot): Promise<void>;
    private snapshotKey;
}
