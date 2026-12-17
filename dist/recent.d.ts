import type { Context, History, StoredMessage } from "./types.js";
/** A generated skill copy at [start, end) of a message's checkpoint text. */
type Edit = {
    start: number;
    end: number;
    text: string;
    skill: string;
};
/** `prefix`/`replacement` are the pre-`edits` format, kept so existing journals still clean. */
type Span = {
    id: string;
    length: number;
    hash: string;
    prefix: number;
    replacement: string;
    edits?: Edit[];
};
/** An admitted user prompt that can join a checkpoint's retained tail before any request shows it. */
export type AdmittedUser = Pick<Extract<StoredMessage, {
    type: "user";
}>, "id" | "type" | "text" | "skills" | "files">;
type RecentMessage = StoredMessage | AdmittedUser;
export declare const recentText: (message: RecentMessage) => string;
export declare class RecentJournal {
    private readonly storage;
    constructor(storage: Context["storage"]);
    load(sessionID: string): Promise<Span[]>;
    /** Replace generated copies of skills that the current epoch pins with confirmations. */
    clean(recent: string, keepID: unknown, spans: Span[], pinned: ReadonlySet<string>): string;
    remember(sessionID: string, history: History, previous: Span[]): Promise<void>;
    admit(sessionID: string, message: AdmittedUser): Promise<void>;
    private key;
}
export {};
