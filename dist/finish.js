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
    let failed;
    try {
        failed = await timed("Stopping BuildKit", () => stop(name, env.STATE_start ?? ""));
    }
    catch (error) {
        failed = reason(error);
    }
    await discard(name);
    if (failed === null) {
        try {
            close(at);
            say(`Build cache for ${key} is ${size(usedBytes(at))}`);
        }
        catch (error) {
            failed = reason(error);
        }
    }
    if (failed !== null) {
        warning(`Build cache for ${key} wasn’t closed cleanly, so the next job may start with an empty cache: ${failed}`);
    }
    await timed("Unmounting disk", () => unmount(env, key));
}
