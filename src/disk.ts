// The builder's disk, as the machine mounts it: the same endpoint as
// checklane/disk's.

import fs from "node:fs";

import { ask, endpoint, onChecklane, reason, warning } from "./lib.ts";
import type { Env, MountAnswer, UnmountAnswer } from "./lib.ts";

/** The commit input's values: when what the job leaves in the cache is kept. */
export const commitModes = ["true", "false", "if-missing"];

// advice is what to do about a disk that isn't mounted, by what the machine said.
const advice: [RegExp, string][] = [
  [/paid from credit/, "Buy credit at https://checklane.sh/usage/billing."],
  [/billing account is locked/, "Check https://checklane.sh/usage/billing for details."],
  [/coming soon/, "Your organization isn’t in the disks preview yet."],
  [
    /at most \d+ disks/,
    "Each cache-key and each checklane/disk step counts toward the limit. Share one cache-key across images built in this job.",
  ],
  [
    /already mounted/,
    "A checklane/disk step in this job already uses this key. Use a different cache-key here.",
  ],
  [
    /did not answer|could not be (put in place|mounted)|the machine answered|fetch failed/,
    "This is a problem on Checklane’s side, not in your workflow. The next job will try again.",
  ],
];

/** Why the disk isn't mounted, and what to do about it. */
export function why(said: string): string {
  const known = advice.find(([pattern]) => pattern.test(said));
  const sentence = `${said.charAt(0).toUpperCase()}${said.slice(1)}`.replace(/[.\s]*$/, ".");

  return known ? `${sentence} ${known[1]}` : sentence;
}

/** Mounts the disk of key at path, or answers why it isn't. */
export async function mount(
  env: Env,
  key: string,
  path: string,
  commit: string,
): Promise<{ mounted: boolean; why: string }> {
  const disks = endpoint(env);
  if (!disks) {
    return {
      mounted: false,
      why: onChecklane(env)
        ? fs.existsSync("/.dockerenv")
          ? "Jobs with container: can’t use a disk."
          : "This Checklane runner doesn’t support disks."
        : "This job isn’t running on Checklane.",
    };
  }
  try {
    const answer = await ask<MountAnswer>(disks, "/mount", { key, path, paths: [path], commit });

    return { mounted: answer.mounted, why: why(answer.skipped || "no reason given") };
  } catch (error) {
    return { mounted: false, why: why(reason(error)) };
  }
}

/** Unmounts the disk of key. The machine does too when the job ends, so this only warns. */
export async function unmount(env: Env, key: string): Promise<boolean> {
  const disks = endpoint(env);
  if (!disks) {
    return false;
  }
  let said: string;
  try {
    const answer = await ask<UnmountAnswer>(disks, "/unmount", { key });
    if (answer.unmounted) {
      return true;
    }
    said = answer.skipped || "no reason given";
  } catch (error) {
    said = reason(error);
  }
  warning(
    `Disk for build cache ${key} couldn’t be unmounted yet; the runner will unmount it when the job ends: ${said}`,
  );

  return false;
}
