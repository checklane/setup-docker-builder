// What the main and post steps share. No dependencies: the runner's Node has
// fetch, and workflow commands are lines on stdout.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
// requestTimeout bounds a request to the disk endpoint: putting a disk in
// place takes seconds.
const requestTimeout = 5 * 60 * 1000;
/** Where the step's lines go: the job's log. Tests replace write. */
export const out = {
    write(line) {
        process.stdout.write(line);
    },
};
/** How the steps run a command. Tests replace run. */
export const shell = {
    run(command, args, timeout) {
        return new Promise((resolve, reject) => {
            execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 64 << 20 }, (error, stdout, stderr) => {
                if (!error) {
                    resolve(stdout);
                    return;
                }
                const said = (stderr || stdout).trim() || error.message;
                const why = error.killed ? `no answer within ${timeout / 1000} seconds` : said;
                reject(new Error(`${command} ${args.slice(0, 2).join(" ")}: ${why}`));
            });
        });
    },
};
/** Runs a command and answers what it printed. */
export function run(command, args, timeout = 60_000) {
    return shell.run(command, args, timeout);
}
/** Runs a command as root: BuildKit's files are root's. */
export function asRoot(command, args, timeout = 120_000) {
    return shell.run("sudo", ["-n", command, ...args], timeout);
}
/** Whether a command succeeds. */
export async function succeeds(command, args) {
    try {
        await run(command, args);
        return true;
    }
    catch {
        return false;
    }
}
// escape makes text safe in a workflow command.
function escape(text) {
    return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
export function say(message) {
    out.write(`${message}\n`);
}
export function notice(message) {
    out.write(`::notice::${escape(message)}\n`);
}
export function warning(message) {
    out.write(`::warning::${escape(message)}\n`);
}
/** Runs work and says in the job’s log how long it took. */
export async function timed(title, work) {
    const started = performance.now();
    try {
        return await work();
    }
    finally {
        say(`${title}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
    }
}
/** Reads an action input as the runner passes it. */
export function input(env, name) {
    return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}
/** Reads an input of one value a line, without the empty lines. */
export function lines(env, name) {
    return input(env, name)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
}
/** Keeps a value for the post step, which reads it as STATE_<name>. */
export function saveState(env, name, value) {
    if (env.GITHUB_STATE) {
        fs.appendFileSync(env.GITHUB_STATE, `${name}=${value}${os.EOL}`);
    }
}
export function setOutput(env, name, value) {
    if (env.GITHUB_OUTPUT) {
        fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}${os.EOL}`);
    }
}
/** Whether the job runs on a Checklane machine: Checklane names its runners checklane-<job>. */
export function onChecklane(env) {
    return (env.RUNNER_NAME ?? "").startsWith("checklane-");
}
/** The machine's disk endpoint, or null when it offers none. */
export function endpoint(env) {
    const url = env.CHECKLANE_DISK_URL;
    const token = env.CHECKLANE_DISK_TOKEN;
    if (!url || !token) {
        return null;
    }
    return { url: url.replace(/\/+$/, ""), token };
}
/** Posts body to a route of the endpoint and answers its JSON. */
export async function ask(disks, route, body) {
    const response = await fetch(disks.url + route, {
        method: "POST",
        headers: { authorization: `Bearer ${disks.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeout),
    });
    if (!response.ok) {
        throw new Error(`the machine answered ${response.status}: ${(await response.text()).trim()}`);
    }
    return (await response.json());
}
/** The message of whatever was thrown. */
export function reason(error) {
    return error instanceof Error ? error.message : String(error);
}
/** The last line of what was thrown, for a warning: the lines before it are what led there. */
export function brief(error) {
    return reason(error).trim().split("\n").at(-1)?.trim() ?? "";
}
