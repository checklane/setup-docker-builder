// Closes the build cache once the job's steps are done, so what is kept is
// whole: BuildKit prunes what is over the limit and ends by itself, and only
// then is the cache marked closed and its disk unmounted.
import { discard, prune, stop } from "./builder.js";
import { unmount } from "./disk.js";
import { reason, say, succeeds, timed, warning } from "./lib.js";
import { close, mountOf, size, usedBytes } from "./state.js";
export async function finish(env) {
    const name = env.STATE_name;
    const key = env.STATE_key;
    if (!name) {
        return;
    }
    if (!key) {
        await succeeds("docker", ["buildx", "rm", "--force", name]);
        return;
    }
    const at = mountOf(name);
    const maxBytes = Number(env.STATE_maxBytes);
    try {
        if (maxBytes > 0 && usedBytes(at) > maxBytes) {
            await timed("Pruning least recently used cache", () => prune(name, maxBytes));
        }
    }
    catch (error) {
        warning(`Couldn’t prune build cache ${key}: ${reason(error)}`);
    }
    let closed = false;
    let failed = "BuildKit was killed before it could finish shutting down";
    try {
        closed = await timed("Stopping BuildKit", () => stop(name));
    }
    catch (error) {
        failed = reason(error);
    }
    await discard(name);
    if (closed) {
        try {
            close(at);
            say(`Build cache for ${key} is ${size(usedBytes(at))}`);
        }
        catch (error) {
            closed = false;
            failed = reason(error);
        }
    }
    if (!closed) {
        warning(`Build cache for ${key} wasn’t closed cleanly, so the next job may start with an empty cache: ${failed}`);
    }
    await timed("Unmounting disk", () => unmount(env, key));
}
