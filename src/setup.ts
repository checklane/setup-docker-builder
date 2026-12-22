// Sets the builder up: BuildKit on the disk of the cache key, or a normal
// builder without a cache when there is no disk. Nothing here fails the job.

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
      say(`Buildx ${await install(env, version)} installed`);
    } catch (error) {
      warning(`Buildx ${version} isn’t installed, so the runner’s own is used: ${reason(error)}`);
    }
  }

  if (await isRunning(name)) {
    await run("docker", ["buildx", "use", name]);
    setOutput(env, "name", name);
    setOutput(env, "cached", "true");
    say(`An earlier step set up the builder of ${key} already: it is the current one again`);
    return;
  }
  // From here the post step has a builder to clean up, whatever comes of it.
  saveState(env, "name", name);

  let cached: boolean | null = null;
  if (usable) {
    cached = await onDisk(env, key, name, wanted);
  } else {
    warning(
      "setup-docker-builder needs a cache-key of 1 to 128 characters on one line, so Docker builds without a cache.",
    );
  }
  if (cached === null && !(await normal(env, name, wanted))) {
    return;
  }
  setOutput(env, "name", name);
  setOutput(env, "cached", String(cached === true));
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
      `commit is true, false or if-missing, not ${commit}: this job reads the build cache and doesn’t change it`,
    );
    commit = "false";
  }
  const at = mountOf(name);
  const disk = await timed("Mounting the disk", () => mount(env, key, at, commit));
  if (!disk.mounted) {
    warning(`Docker builds without the cache of ${key} in this job. ${disk.why}`);
    return null;
  }
  saveState(env, "key", key);

  try {
    let holds = found(at);
    if (holds === "damaged") {
      warning(
        `The build cache of ${key} wasn’t closed by the job that saved it, so this job starts with an empty one.`,
      );
      await clear(at);
      holds = "empty";
    }
    const before = usedBytes(at);
    if (!(await startOn(env, key, name, wanted, at, holds === "whole"))) {
      holds = "empty";
    }
    saveState(env, "maxBytes", String(wanted.maxBytes));
    notice(
      holds === "whole"
        ? `Docker builds with the cache of ${key}: ${size(before)}`
        : `Docker builds with the cache of ${key}, which is empty`,
    );

    return holds === "whole";
  } catch (error) {
    say(reason(error));
    warning(`Docker builds without the cache of ${key} in this job: ${brief(error)}`);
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
    await timed("Starting BuildKit on an empty cache", () => start(env, name, wanted, at));
  } catch (error) {
    await discard(name);
    await putBack(at);
    leave(at, whole);
    throw error;
  }
  await dropAside(at);
  warning(
    `BuildKit doesn’t start on the build cache of ${key}, so this job starts with an empty one. The log of this step says why.`,
  );

  return false;
}

// leave leaves a state this job didn't use, marked closed when it is.
function leave(at: string, whole: boolean): void {
  if (whole) {
    close(at);
    return;
  }
  say("BuildKit didn’t close the build cache, so the next job starts with an empty one");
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
    warning(`No builder is set up, so Docker builds with its default one: ${brief(error)}`);
    return false;
  }
}
