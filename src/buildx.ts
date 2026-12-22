// Installs a Buildx of the version a step asks for, from its release on
// GitHub, checked against the release's checksums.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Env } from "./lib.ts";

const releases = "https://github.com/docker/buildx/releases";
const downloadTimeout = 2 * 60 * 1000;
const architectures: Record<string, string> = { x64: "amd64", arm64: "arm64" };

async function get(url: string): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeout) });
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`);
  }

  return response;
}

/** The release a version names: latest is what GitHub's link to it leads to. */
export async function release(version: string): Promise<string> {
  if (version === "latest") {
    return (await get(`${releases}/latest`)).url.split("/").pop() ?? "";
  }

  return version.startsWith("v") ? version : `v${version}`;
}

/** The checksum a checksums.txt names for a file. */
export function checksum(sums: string, file: string): string {
  for (const line of sums.split("\n")) {
    const [sum, name] = line.trim().split(/\s+/);
    if (sum && name?.replace(/^\*/, "") === file) {
      return sum;
    }
  }
  throw new Error(`release checksums.txt doesn’t list ${file}`);
}

/** Installs the version for the job's user and answers which it is. */
export async function install(env: Env, version: string): Promise<string> {
  const tag = await release(version);
  const architecture = architectures[process.arch];
  if (process.platform !== "linux" || !architecture) {
    throw new Error(`no Buildx release for ${process.platform}/${process.arch}`);
  }
  const file = `buildx-${tag}.linux-${architecture}`;
  const [sums, binary] = await Promise.all([
    get(`${releases}/download/${tag}/checksums.txt`).then((response) => response.text()),
    get(`${releases}/download/${tag}/${file}`).then((response) => response.arrayBuffer()),
  ]);
  const bytes = Buffer.from(binary);
  if (createHash("sha256").update(bytes).digest("hex") !== checksum(sums, file)) {
    throw new Error(`checksum mismatch for ${file}`);
  }
  const docker = env.DOCKER_CONFIG || path.join(env.HOME || os.homedir(), ".docker");
  const plugins = path.join(docker, "cli-plugins");
  fs.mkdirSync(plugins, { recursive: true });
  const plugin = path.join(plugins, "docker-buildx");
  fs.writeFileSync(`${plugin}.new`, bytes, { mode: 0o755 });
  fs.renameSync(`${plugin}.new`, plugin);

  return tag;
}
