// The build cache on the disk: BuildKit's state in one folder and, beside
// it, a mark that BuildKit closed it.
//
// BuildKit writes the database of its cache (cache.db) without waiting for
// the disk, so a copy taken while it ran, or after it was killed, can be damaged
// without BuildKit noticing as it starts. The mark says the state is whole: it
// is taken away before BuildKit starts and put back only once BuildKit ended
// by itself. State without it is thrown away.
import fs from "node:fs";
import path from "node:path";
import { asRoot } from "./lib.js";
/** Where the disk of a builder is mounted. The disk keeps a folder per path, so it never changes. */
export function mountOf(name) {
    return `/var/lib/checklane-builder/${name}`;
}
export function stateOf(mount) {
    return path.join(mount, "state");
}
function markOf(mount) {
    return path.join(mount, "closed.json");
}
// flush writes a file or folder to the disk before anything after it.
function flush(at) {
    const file = fs.openSync(at, "r");
    try {
        fs.fsyncSync(file);
    }
    finally {
        fs.closeSync(file);
    }
}
/** What the disk holds: nothing, a whole state, or one BuildKit never closed. */
export function found(mount) {
    if (!fs.existsSync(stateOf(mount))) {
        return "empty";
    }
    return fs.existsSync(markOf(mount)) ? "whole" : "damaged";
}
/** Takes the mark away, before BuildKit starts. */
export function open(mount) {
    fs.rmSync(markOf(mount), { force: true });
    flush(mount);
}
/** Puts the mark back, once BuildKit ended by itself. */
export function close(mount) {
    const mark = markOf(mount);
    fs.writeFileSync(`${mark}.new`, `${JSON.stringify({ closedAt: new Date().toISOString() })}\n`);
    flush(`${mark}.new`);
    fs.renameSync(`${mark}.new`, mark);
    flush(mount);
}
/** Throws the state away. */
export async function clear(mount) {
    await asRoot("rm", ["-rf", stateOf(mount)], 5 * 60 * 1000);
}
/** How many bytes the disk holds, counted as Checklane counts them. */
export function usedBytes(mount) {
    const stats = fs.statfsSync(mount);
    return (stats.blocks - stats.bfree) * stats.bsize;
}
/** Bytes as people read them. */
export function size(bytes) {
    return bytes < 1024 ** 3
        ? `${Math.round(bytes / 1024 ** 2)} MiB`
        : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}
