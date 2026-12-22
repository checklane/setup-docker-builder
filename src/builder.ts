// The Buildx builder: Docker's own docker-container driver, so everything
// that builds with Buildx works on it unchanged. The driver keeps BuildKit's
// state in a Docker volume named after the builder; made beforehand as a bind
// of a folder on the disk, that volume is the disk.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { asRoot, input, lines, run, succeeds } from "./lib.ts";
import type { Env } from "./lib.ts";

// bootTimeout bounds creating the builder: its image is pulled first.
const bootTimeout = 5 * 60 * 1000;

/** How long BuildKit gets to end by itself before Docker kills it. */
export const stopSeconds = 30;

const giB = 1024 ** 3;

/** The builder of a cache key: the same name in every job, so its folder on the disk is too. */
export function builderName(key: string): string {
  return `checklane-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

/** The container Buildx runs the builder's BuildKit in. */
export function containerOf(name: string): string {
  return `buildx_buildkit_${name}0`;
}

/** The volume Buildx keeps the builder's state in. */
export function volumeOf(name: string): string {
  return `${containerOf(name)}_state`;
}

/** What the step's inputs say of the builder. */
export type Settings = {
  maxBytes: number;
  parallelism: number;
  platforms: string;
  driverOpts: string[];
};

/** Reads the inputs; one that can't be read is left at its default, and wrong says so. */
export function settings(env: Env, wrong: (message: string) => void): Settings {
  let gib = Number(input(env, "max-cache-size") || "20");
  if (!Number.isFinite(gib) || gib <= 0) {
    wrong(
      `Invalid max-cache-size "${input(env, "max-cache-size")}" (expected a positive number of GiB). Using the default of 20 GiB.`,
    );
    gib = 20;
  }
  const given = input(env, "max-parallelism");
  let parallelism = Number(given || "0");
  if (!Number.isInteger(parallelism) || parallelism < 0) {
    wrong(
      `Invalid max-parallelism "${given}" (expected a whole number). Running without a parallelism limit.`,
    );
    parallelism = 0;
  }
  const driverOpts = lines(env, "driver-opts");
  const version = input(env, "buildkit-version");
  if (version && !driverOpts.some((opt) => /(^|,)"?image=/.test(opt))) {
    driverOpts.unshift(`image=moby/buildkit:${version}`);
  }

  return {
    maxBytes: Math.round(gib * giB),
    parallelism,
    platforms: lines(env, "platforms").join(","),
    driverOpts,
  };
}

/** Buildx's folder, where it reads a default BuildKit config from. */
export function buildxFolder(env: Env): string {
  const docker = env.DOCKER_CONFIG || path.join(env.HOME || os.homedir(), ".docker");

  return env.BUILDX_CONFIG || path.join(docker, "buildx");
}

/**
 * BuildKit's config: the machine's default one, which has the mirror of
 * Docker Hub, with the cache's limit. Buildx reads the default only when it is
 * given no other, so it is copied here. One that sets up the worker itself is
 * left as it is.
 *
 * BuildKit's own cleaning rules are replaced: they drop cache mounts and
 * build contexts not used for two days, which a cache kept between jobs would
 * lose every weekend.
 */
export function buildkitConfig(base: string, wanted: Settings): string {
  if (/^\s*\[+\s*worker\s*\.\s*oci/m.test(base)) {
    return base;
  }
  const own = ["[worker.oci]", "  gc = true"];
  if (wanted.parallelism > 0) {
    own.push(`  max-parallelism = ${wanted.parallelism}`);
  }
  own.push(
    "  [[worker.oci.gcpolicy]]",
    `    maxUsedSpace = ${wanted.maxBytes}`,
    "  [[worker.oci.gcpolicy]]",
    "    all = true",
    `    maxUsedSpace = ${wanted.maxBytes}`,
  );

  return `${base.trimEnd()}\n\n${own.join("\n")}\n`.trimStart();
}

function defaultConfig(env: Env): string {
  try {
    return fs.readFileSync(path.join(buildxFolder(env), "buildkitd.default.toml"), "utf8");
  } catch {
    return "";
  }
}

/** Whether the builder is set up and running already, by an earlier step of the job. */
export async function isRunning(name: string): Promise<boolean> {
  try {
    const state = await run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      containerOf(name),
    ]);
    return state.trim() === "true" && (await succeeds("docker", ["buildx", "inspect", name]));
  } catch {
    return false;
  }
}

/**
 * What became of a BuildKit that didn't start: it never ran (its image wasn't
 * pulled, its volume wasn't made), it runs still without an answer, or it
 * ended, once or, as Docker starts it again, over and over.
 */
export async function outcome(name: string): Promise<"never ran" | "runs" | "ended"> {
  let said: string;
  try {
    said = await run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}",
      containerOf(name),
    ]);
  } catch {
    return "never ran";
  }
  const [running, restarts, started] = said.trim().split(" ");
  if (Number(restarts) > 0) {
    return "ended";
  }
  if (running === "true") {
    return "runs";
  }

  return !started || started.startsWith("0001-") ? "never ran" : "ended";
}

/**
 * When BuildKit started, to know as the job ends whether it is the same run of
 * it; "" when Docker started it again already.
 */
export async function startOf(name: string): Promise<string> {
  try {
    const format = "{{.RestartCount}} {{.State.StartedAt}}";
    const said = await run("docker", ["inspect", "--format", format, containerOf(name)]);
    const [restarts, started] = said.trim().split(" ");
    return restarts === "0" && started ? started : "";
  } catch {
    return "";
  }
}

/** Makes the builder's volume a bind of folder, so its state is on the disk. */
export async function bindState(name: string, folder: string): Promise<void> {
  await asRoot("mkdir", ["-p", folder]);
  const options = ["type=none", "o=bind", `device=${folder}`].flatMap((one) => ["--opt", one]);
  await run("docker", ["volume", "create", "--driver", "local", ...options, volumeOf(name)]);
}

/** Creates the builder, starts its BuildKit and makes it the current one. */
export async function create(env: Env, name: string, wanted: Settings): Promise<void> {
  const folder = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), "checklane-builder-"));
  const config = path.join(folder, "buildkitd.toml");
  fs.writeFileSync(config, buildkitConfig(defaultConfig(env), wanted));
  const args = ["buildx", "create", "--name", name, "--driver", "docker-container"];
  args.push("--buildkitd-config", config);
  // What docker/setup-buildx-action allows, so a build that asks for them works here too.
  args.push(
    "--buildkitd-flags",
    "--allow-insecure-entitlement security.insecure --allow-insecure-entitlement network.host",
  );
  for (const opt of wanted.driverOpts) {
    args.push("--driver-opt", opt);
  }
  if (wanted.platforms) {
    args.push("--platform", wanted.platforms);
  }
  args.push("--bootstrap", "--use");
  try {
    await run("docker", args, bootTimeout);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** Removes what is left of a builder that didn't start. Its state on the disk stays. */
export async function discard(name: string): Promise<void> {
  await succeeds("docker", ["buildx", "rm", "--force", "--keep-state", name]);
  await succeeds("docker", ["rm", "--force", containerOf(name)]);
  await succeeds("docker", ["volume", "rm", "--force", volumeOf(name)]);
}

/** The last lines BuildKit said, when a builder doesn't start. */
export async function lastWords(name: string): Promise<string> {
  try {
    return (await run("docker", ["logs", "--tail", "20", containerOf(name)])).trim();
  } catch {
    return "";
  }
}

/** Has BuildKit remove what was used longest ago, until the cache is under maxBytes. */
export async function prune(name: string, maxBytes: number): Promise<void> {
  const args = ["buildx", "--builder", name, "prune", "--force", "--max-used-space", `${maxBytes}`];
  await run("docker", args, bootTimeout);
  // The images of Dockerfile syntaxes and the like, only when that wasn't enough.
  await run("docker", [...args, "--all"], bootTimeout);
}

// halt stops the container, giving BuildKit time to close its databases, and
// removes it, which lets go of the disk. It answers its exit code and when that
// run of it started.
async function halt(name: string): Promise<{ code: string; start: string }> {
  const container = containerOf(name);
  await run("docker", ["stop", "--time", `${stopSeconds}`, container], (stopSeconds + 30) * 1000);
  const code = await run("docker", ["inspect", "--format", "{{.State.ExitCode}}", container]);
  const start = await startOf(name);
  await run("docker", ["rm", container]);

  return { code: code.trim(), start };
}

// closed are the exit codes of a BuildKit that ended by itself, its databases
// closed: 0, or 1 in the versions that call the signal an error and for an
// error as it starts. One that was killed (137) or panicked (2) didn't.
const closed = ["0", "1"];

// noBuildKit are the exit codes of an image that has no BuildKit to run.
const noBuildKit = ["126", "127"];

/**
 * Stops a BuildKit that works, and answers why its state isn't whole, null when
 * it is. One that was killed during a build runs again by now: Docker starts it
 * again, and so does the next docker buildx command, which Docker doesn't count
 * as a restart. It ends well then, on a state that may be damaged. So the run
 * that ends must be the one that started at start.
 */
export async function stop(name: string, start: string): Promise<string | null> {
  const ran = await isRunning(name);
  const last = await halt(name);
  if (!ran) {
    return "BuildKit stopped during the job";
  }
  if (!closed.includes(last.code)) {
    return "BuildKit was killed before it could finish shutting down";
  }

  return start && last.start === start ? null : "BuildKit stopped and started again during the job";
}

/** Stops a BuildKit that didn't start, and answers whether it left the state closed. */
export async function giveUp(name: string): Promise<boolean> {
  try {
    return [...closed, ...noBuildKit].includes((await halt(name)).code);
  } catch {
    return false;
  }
}
