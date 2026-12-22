// Sets the builder up: BuildKit on the disk of the cache key, or a normal
// builder without a cache when there is no disk. Nothing here fails the job.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  bindState,
  builderName,
  create,
  discard,
  giveUp,
  isRunning,
  lastWords,
  outcome,
  settings,
  startOf,
} from "./builder.ts";
import type { Settings } from "./builder.ts";
import { install } from "./buildx.ts";
import { commitModes, mount, unmount } from "./disk.ts";
import {
  brief,
  input,
  notice,
  reason,
  run,
  saveState,
  say,
  setOutput,
  timed,
  warning,
} from "./lib.ts";
import type { Env } from "./lib.ts";
import {
  clear,
  close,
  dropAside,
  found,
  mountOf,
  open,
  putAside,
  putBack,
  size,
  stateOf,
  usedBytes,
} from "./state.ts";

export async function setup(env: Env): Promise<void> {
  const key = input(env, "cache-key");
  const usable = key !== "" && key.length <= 128 && !/[\r\n]/.test(key);
  const name = builderName(key || "none");
  const wanted = settings(env, warning);

  const version = input(env, "buildx-version");
  if (version) {
    try {
      say(`Installed Buildx ${await install(env, version)}`);
    } catch (error) {
      warning(
        `Couldn’t install Buildx ${version}, using the runner’s built-in version instead: ${reason(error)}`,
      );
    }
  }

  if (await isRunning(name)) {
    await run("docker", ["buildx", "use", name]);
    setOutput(env, "name", name);
    setOutput(env, "cached", String(startedCached(env, name)));
    say(
      `Builder for ${key} is already running from an earlier step; selected it as the active builder`,
    );
    return;
  }
  // From here the post step has a builder to clean up, whatever comes of it.
  saveState(env, "name", name);

  let cached: boolean | null = null;
  if (usable) {
    cached = await onDisk(env, key, name, wanted);
  } else {
    warning(
      "setup-docker-builder requires a cache-key of 1 to 128 characters on one line. Setting up a normal builder without a saved cache.",
    );
  }
  if (cached === null && !(await normal(env, name, wanted))) {
    return;
  }
  setOutput(env, "name", name);
  setOutput(env, "cached", String(cached === true));
  fs.rmSync(cachedNote(env, name), { force: true });
  if (cached) {
    fs.writeFileSync(cachedNote(env, name), "");
  }
}

// cachedNote is a file that says the builder started with a cache, for later
// steps of the job with the same key: a step's own state only reaches its post step.
function cachedNote(env: Env, name: string): string {
  return path.join(env.RUNNER_TEMP || os.tmpdir(), `${name}.cached`);
}

function startedCached(env: Env, name: string): boolean {
  return fs.existsSync(cachedNote(env, name));
}

// onDisk starts the builder on the key's disk and answers whether it had a
// cache; null when there is no disk or BuildKit doesn't start on it.
async function onDisk(
  env: Env,
  key: string,
  name: string,
  wanted: Settings,
): Promise<boolean | null> {
  let commit = input(env, "commit") || "true";
  if (!commitModes.includes(commit)) {
    warning(
      `Invalid commit value "${commit}" (expected true, false or if-missing). Continuing read-only so this job doesn’t modify the build cache.`,
    );
    commit = "false";
  }
  const at = mountOf(name);
  const disk = await timed("Mounting disk", () => mount(env, key, at, commit));
  if (!disk.mounted) {
    warning(`Setting up a normal builder without the saved cache for ${key}. ${disk.why}`);
    return null;
  }
  saveState(env, "key", key);

  try {
    let holds = found(at);
    if (holds === "damaged") {
      warning(
        `The build cache for ${key} wasn’t closed cleanly by the previous job, so this job starts with an empty cache.`,
      );
      await clear(at);
      holds = "empty";
    }
    const before = usedBytes(at);
    if (!(await startOn(env, key, name, wanted, at, holds === "whole"))) {
      holds = "empty";
    }
    saveState(env, "maxBytes", String(wanted.maxBytes));
    saveState(env, "start", await startOf(name));
    notice(
      holds === "whole"
        ? `Docker builder ready with cached state for ${key} (${size(before)})`
        : `Docker builder ready with an empty cache for ${key}`,
    );

    return holds === "whole";
  } catch (error) {
    say(reason(error));
    warning(
      `Couldn’t start the builder with the cache for ${key}; falling back to a normal builder without a saved cache: ${brief(error)}`,
    );
    await discard(name);
    await unmount(env, key);
    saveState(env, "key", "");

    return null;
  }
}

// startOn starts BuildKit on the state at the mount, whole or empty, and
// answers whether it runs on what was there. A whole state is only thrown
// away when it is what stops BuildKit: BuildKit ends on it and starts on an
// empty one. Whatever else fails (an image that can't be pulled, an option
// BuildKit doesn't take) leaves it for the next job, and throws. The mark goes
// back only when BuildKit never ran on it or closed it.
async function startOn(
  env: Env,
  key: string,
  name: string,
  wanted: Settings,
  at: string,
  filled: boolean,
): Promise<boolean> {
  let whole: boolean;
  open(at);
  try {
    await timed("Starting BuildKit", () => start(env, name, wanted, at));
    return true;
  } catch (error) {
    const became = await outcome(name);
    const words = await lastWords(name);
    whole = became === "never ran" || (await giveUp(name));
    await discard(name);
    if (!filled) {
      await clear(at);
      throw error;
    }
    if (became !== "ended") {
      leave(at, whole);
      throw error;
    }
    say(`${reason(error)}\n${words}`);
  }

  await putAside(at);
  try {
    await timed("Starting BuildKit with an empty cache", () => start(env, name, wanted, at));
  } catch (error) {
    await discard(name);
    await putBack(at);
    leave(at, whole);
    throw error;
  }
  await dropAside(at);
  warning(
    `BuildKit couldn’t start with the saved cache for ${key}, so this job starts with an empty cache. See the step log above for details.`,
  );

  return false;
}

// leave leaves a state this job didn't use, marked closed when it is.
function leave(at: string, whole: boolean): void {
  if (whole) {
    close(at);
    return;
  }
  say("BuildKit didn’t close cleanly, so the next job will start with an empty cache");
}

async function start(env: Env, name: string, wanted: Settings, at: string): Promise<void> {
  await bindState(name, stateOf(at));
  await create(env, name, wanted);
}

// normal starts a builder without a disk, as docker/setup-buildx-action does.
async function normal(env: Env, name: string, wanted: Settings): Promise<boolean> {
  try {
    await timed("Starting BuildKit", () => create(env, name, wanted));
    return true;
  } catch (error) {
    await discard(name);
    say(reason(error));
    warning(
      `Couldn’t set up the Buildx builder; Docker will use its default builder instead: ${brief(error)}`,
    );
    return false;
  }
}
