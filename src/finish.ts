// Closes the build cache once the job's steps are done, so what is kept is
// whole: BuildKit prunes what is over the limit and ends by itself, and only
// then is the cache marked closed and its disk unmounted.

import { discard, prune, stop } from "./builder.ts";
import { unmount } from "./disk.ts";
import { reason, say, succeeds, timed, warning } from "./lib.ts";
import type { Env } from "./lib.ts";
import { close, mountOf, size, usedBytes } from "./state.ts";

export async function finish(env: Env): Promise<void> {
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
      await timed("Removing what was used longest ago", () => prune(name, maxBytes));
    }
  } catch (error) {
    warning(`The build cache of ${key} isn’t pruned: ${reason(error)}`);
  }

  let closed = false;
  let failed = "BuildKit was killed before it was done";
  try {
    closed = await timed("Stopping BuildKit", () => stop(name));
  } catch (error) {
    failed = reason(error);
  }
  await discard(name);
  if (closed) {
    try {
      close(at);
      say(`The build cache of ${key} holds ${size(usedBytes(at))}`);
    } catch (error) {
      closed = false;
      failed = reason(error);
    }
  }
  if (!closed) {
    warning(
      `The build cache of ${key} isn’t closed, so the next job may start with an empty one: ${failed}`,
    );
  }
  await timed("Unmounting the disk", () => unmount(env, key));
}
