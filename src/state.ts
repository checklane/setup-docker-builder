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

import { asRoot } from "./lib.ts";

/** The folder the disks are mounted in. Tests replace root. */
export const mounts = { root: "/var/lib/checklane-builder" };

/** Where the disk of a builder is mounted. The disk keeps a folder per path, so it never changes. */
export function mountOf(name: string): string {
  return path.join(mounts.root, name);
}

export function stateOf(mount: string): string {
  return path.join(mount, "state");
}

function markOf(mount: string): string {
  return path.join(mount, "closed.json");
}

// flush writes a file or folder to the disk before anything after it.
function flush(at: string): void {
  const file = fs.openSync(at, "r");
  try {
    fs.fsyncSync(file);
  } finally {
    fs.closeSync(file);
  }
}

/** What the disk holds: nothing, a whole state, or one BuildKit never closed. */
export function found(mount: string): "empty" | "whole" | "damaged" {
  if (!fs.existsSync(stateOf(mount))) {
    return "empty";
  }

  return fs.existsSync(markOf(mount)) ? "whole" : "damaged";
}

/** Takes the mark away, before BuildKit starts. */
export function open(mount: string): void {
  fs.rmSync(markOf(mount), { force: true });
  flush(mount);
}

/** Puts the mark back, once BuildKit ended by itself. */
export function close(mount: string): void {
  const mark = markOf(mount);
  fs.writeFileSync(`${mark}.new`, `${JSON.stringify({ closedAt: new Date().toISOString() })}\n`);
  flush(`${mark}.new`);
  fs.renameSync(`${mark}.new`, mark);
  flush(mount);
}

// asideOf is where a state waits while BuildKit tries an empty one.
function asideOf(mount: string): string {
  return path.join(mount, "aside");
}

/** Throws the state away, and one put aside. */
export async function clear(mount: string): Promise<void> {
  await asRoot("rm", ["-rf", stateOf(mount), asideOf(mount)], 5 * 60 * 1000);
}

/** Puts the state aside, for BuildKit to try an empty one. */
export async function putAside(mount: string): Promise<void> {
  await asRoot("mv", ["-T", stateOf(mount), asideOf(mount)]);
}

/** Throws away the state put aside: BuildKit starts on an empty one. */
export async function dropAside(mount: string): Promise<void> {
  await asRoot("rm", ["-rf", asideOf(mount)], 5 * 60 * 1000);
}

/** Puts the state back in place of the one BuildKit tried. */
export async function putBack(mount: string): Promise<void> {
  await asRoot("rm", ["-rf", stateOf(mount)]);
  await asRoot("mv", ["-T", asideOf(mount), stateOf(mount)]);
}

/** How many bytes the disk holds, counted as Checklane counts them. */
export function usedBytes(mount: string): number {
  const stats = fs.statfsSync(mount);

  return (stats.blocks - stats.bfree) * stats.bsize;
}

/** Bytes as people read them. */
export function size(bytes: number): string {
  return bytes < 1024 ** 3
    ? `${Math.round(bytes / 1024 ** 2)} MiB`
    : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}
