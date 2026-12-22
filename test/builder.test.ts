import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { builderName, buildkitConfig, settings, stop, volumeOf } from "../src/builder.ts";
import { checksum } from "../src/buildx.ts";
import { why } from "../src/disk.ts";
import { finish } from "../src/finish.ts";
import { out, shell } from "../src/lib.ts";
import type { Env } from "../src/lib.ts";
import { setup } from "../src/setup.ts";
import { close, found, mounts, open, size } from "../src/state.ts";

type Asked = { route: string; body: unknown };

// machine is a disk endpoint answering each route with what it is given,
// recording what it was asked.
async function machine(t: TestContext, answers: Record<string, unknown>) {
  const asked: Asked[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const route = request.url ?? "";
      asked.push({ route, body: JSON.parse(body) });
      response.writeHead(200).end(JSON.stringify(answers[route]));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());

  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// output captures what the step writes.
function output(t: TestContext): string[] {
  const written: string[] = [];
  const write = out.write;
  out.write = (line) => {
    written.push(line);
  };
  t.after(() => {
    out.write = write;
  });

  return written;
}

// docker stands in for every command: answers says what one prints, or
// throws; a container isn't running unless it says so.
function docker(t: TestContext, answers: (line: string) => string = () => ""): string[] {
  const commands: string[] = [];
  const run = shell.run;
  shell.run = async (command, args) => {
    const line = [command, ...args].join(" ");
    commands.push(line);
    return answers(line);
  };
  t.after(() => {
    shell.run = run;
  });

  return commands;
}

function folder(t: TestContext): string {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), "checklane-builder-test-"));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));

  return at;
}

function job(t: TestContext, extra: Env): Env & { GITHUB_STATE: string; GITHUB_OUTPUT: string } {
  const at = folder(t);

  return {
    HOME: at,
    RUNNER_TEMP: at,
    GITHUB_STATE: path.join(at, "state"),
    GITHUB_OUTPUT: path.join(at, "output"),
    ...extra,
  };
}

test("a key names the same builder in every job", () => {
  assert.equal(builderName("web"), builderName("web"));
  assert.notEqual(builderName("web"), builderName("api"));
  assert.match(builderName("a key/with: anything"), /^checklane-[0-9a-f]{12}$/);
  assert.equal(volumeOf("checklane-1"), "buildx_buildkit_checklane-10_state");
});

test("reads the inputs, and warns about one it can’t read", () => {
  const wrong: string[] = [];
  const read = settings(
    {
      "INPUT_MAX-CACHE-SIZE": "lots",
      "INPUT_MAX-PARALLELISM": "-1",
      "INPUT_BUILDKIT-VERSION": "v0.35.2",
      "INPUT_DRIVER-OPTS": "network=host\n\nenv.A=b",
      INPUT_PLATFORMS: "linux/amd64\nlinux/arm64",
    },
    (message) => wrong.push(message),
  );
  assert.deepEqual(read, {
    maxBytes: 20 * 1024 ** 3,
    parallelism: 0,
    platforms: "linux/amd64,linux/arm64",
    driverOpts: ["image=moby/buildkit:v0.35.2", "network=host", "env.A=b"],
  });
  assert.equal(wrong.length, 2);
});

test("an image in driver-opts wins over buildkit-version", () => {
  const read = settings(
    { "INPUT_BUILDKIT-VERSION": "v0.35.2", "INPUT_DRIVER-OPTS": "image=example.com/buildkit" },
    assert.fail,
  );
  assert.deepEqual(read.driverOpts, ["image=example.com/buildkit"]);
});

test("BuildKit’s config keeps the mirror and adds the cache’s limit", () => {
  const wanted = { maxBytes: 5, parallelism: 3, platforms: "", driverOpts: [] };
  const mirror = '[registry."docker.io"]\n  mirrors = ["192.0.2.1:5000"]\n';
  const config = buildkitConfig(mirror, wanted);
  assert.ok(config.startsWith(mirror.trimEnd()));
  assert.match(config, /\[worker\.oci\]\n {2}gc = true\n {2}max-parallelism = 3\n/);
  assert.equal(config.match(/maxUsedSpace = 5\n/g)?.length, 2);
  assert.doesNotMatch(config, /keepDuration/);

  const own = "[worker.oci]\n  gc = false\n";
  assert.equal(buildkitConfig(own, wanted), own);
});

test("a state is whole only once BuildKit closed it", (t) => {
  const mount = folder(t);
  assert.equal(found(mount), "empty");
  fs.mkdirSync(path.join(mount, "state"));
  assert.equal(found(mount), "damaged");
  close(mount);
  assert.equal(found(mount), "whole");
  open(mount);
  assert.equal(found(mount), "damaged");
});

test("BuildKit closed its state when it ran and ended by itself", async (t) => {
  const first = "2026-01-01T00:00:00.1Z";
  const later = "2026-01-01T00:05:00.2Z";
  for (const [running, ended, whole] of [
    ["true", `0 0 ${first}`, true],
    ["true", `1 0 ${first}`, true],
    ["true", `2 0 ${first}`, false],
    ["true", `137 0 ${first}`, false],
    ["false", `1 0 ${first}`, false],
    // Killed during a build and started again, by Docker or by Buildx, which
    // leaves the count at 0: it ends well, on a cache that may be damaged.
    ["true", `0 1 ${later}`, false],
    ["true", `0 0 ${later}`, false],
  ] as const) {
    await t.test(`running ${running}, ended ${ended}`, async (inner) => {
      const [code, ...run] = ended.split(" ");
      docker(inner, (line) =>
        line.includes("State.Running")
          ? running
          : line.includes("State.ExitCode")
            ? (code ?? "")
            : line.includes("StartedAt")
              ? run.join(" ")
              : "",
      );
      assert.equal((await stop("checklane-1", first)) === null, whole);
    });
  }
  await t.test("a start that isn’t known is never whole", async (inner) => {
    docker(inner, (line) =>
      line.includes("State.Running") ? "true" : line.includes("State.ExitCode") ? "0" : "0 ",
    );
    assert.notEqual(await stop("checklane-1", ""), null);
  });
});

test("off Checklane, warns and sets up a normal builder", async (t) => {
  const lines = output(t);
  const commands = docker(t);
  const env = job(t, { "INPUT_CACHE-KEY": "web" });
  await setup(env);
  assert.match(
    lines.join(""),
    /::warning::Setting up a normal builder without the saved cache for web\. This job isn’t running on Checklane\./,
  );
  assert.ok(commands.some((line) => line.startsWith("docker buildx create")));
  assert.ok(!commands.some((line) => line.startsWith("docker volume create")));
  assert.equal(
    fs.readFileSync(env.GITHUB_OUTPUT, "utf8"),
    `name=${builderName("web")}\ncached=false\n`,
  );
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), `name=${builderName("web")}\n`);

  await finish({ ...env, STATE_name: builderName("web") });
  assert.equal(commands.at(-1), `docker buildx rm --force ${builderName("web")}`);
});

test("without a disk, says why and sets up a normal builder", async (t) => {
  const disks = await machine(t, {
    "/mount": { mounted: false, skipped: "disks are paid from credit" },
  });
  const lines = output(t);
  const commands = docker(t);
  const env = job(t, {
    "INPUT_CACHE-KEY": "web",
    CHECKLANE_DISK_URL: disks.url,
    CHECKLANE_DISK_TOKEN: "token",
  });
  await setup(env);
  const at = `/var/lib/checklane-builder/${builderName("web")}`;
  assert.deepEqual(disks.asked, [
    { route: "/mount", body: { key: "web", path: at, paths: [at], commit: "true" } },
  ]);
  assert.match(lines.join(""), /Disks are paid from credit\. Buy credit at https/);
  assert.ok(commands.some((line) => line.startsWith("docker buildx create")));
});

test("a builder that doesn’t start leaves the job Docker’s default one", async (t) => {
  const lines = output(t);
  docker(t, (line) => {
    if (line.startsWith("docker buildx create")) {
      throw new Error("no such image");
    }
    return "";
  });
  await setup(job(t, { "INPUT_CACHE-KEY": "web" }));
  assert.match(lines.join(""), /::warning::Couldn’t set up the Buildx builder; .*: no such image/);
  assert.equal(process.exitCode ?? 0, 0);
});

test("a second step with the key uses the builder that is there", async (t) => {
  output(t);
  const commands = docker(t, (line) => (line.includes("State.Running") ? "true\n" : ""));
  const env = job(t, { "INPUT_CACHE-KEY": "web" });
  await setup(env);
  assert.equal(commands.at(-1), `docker buildx use ${builderName("web")}`);
  assert.ok(!fs.existsSync(env.GITHUB_STATE));
});

test("a second step with the key says whether the first one found a cache", async (t) => {
  for (const whole of [true, false]) {
    await t.test(`${whole ? "a" : "no"} cache`, async (inner) => {
      let created = false;
      const { env } = await onWhole(
        inner,
        (line) => {
          created ||= line.startsWith("docker buildx create");
          return line.includes("State.Running") ? String(created) : "";
        },
        whole,
      );
      const second = { ...env, GITHUB_OUTPUT: `${env.GITHUB_OUTPUT}-2` };
      await setup(second);
      for (const one of [env, second]) {
        assert.match(fs.readFileSync(one.GITHUB_OUTPUT, "utf8"), new RegExp(`cached=${whole}`));
      }
    });
  }
});

test("an unknown reason is said as given", () => {
  assert.equal(why("a reason from a newer machine"), "A reason from a newer machine.");
  assert.match(
    why("a job mounts at most 4 disks"),
    /^A job mounts at most 4 disks\. Each cache-key/,
  );
});

test("reads a release’s checksums", () => {
  const sums = "aa *buildx-v1.linux-amd64\nbb *buildx-v1.linux-arm64\n";
  assert.equal(checksum(sums, "buildx-v1.linux-arm64"), "bb");
  assert.throws(
    () => checksum(sums, "buildx-v1.linux-riscv64"),
    /doesn’t list buildx-v1.linux-riscv64/,
  );
});

test("sizes are read by people", () => {
  assert.equal(size(300 * 1024 ** 2), "300 MiB");
  assert.equal(size(2.5 * 1024 ** 3), "2.5 GiB");
});

// onWhole runs the step on a disk that holds a whole cache, with docker
// answering as answers says and root's commands done for real. It answers
// whether the cache is still there, and what is on the disk after.
async function onWhole(t: TestContext, answers: (line: string) => string, whole = true) {
  const disks = await machine(t, { "/mount": { mounted: true }, "/unmount": { unmounted: true } });
  const root = mounts.root;
  mounts.root = folder(t);
  t.after(() => {
    mounts.root = root;
  });
  const at = path.join(mounts.root, builderName("web"));
  const layer = path.join(at, "state", "layer");
  fs.mkdirSync(path.dirname(layer), { recursive: true });
  fs.writeFileSync(layer, "a layer");
  if (whole) {
    close(at);
  }
  const lines = output(t);
  const commands = docker(t, (line) => {
    if (line.startsWith("sudo -n ")) {
      const [command, ...args] = line.split(" ").slice(2);
      return execFileSync(command ?? "", args, { encoding: "utf8" });
    }
    return answers(line);
  });
  const env = job(t, {
    "INPUT_CACHE-KEY": "web",
    CHECKLANE_DISK_URL: disks.url,
    CHECKLANE_DISK_TOKEN: "token",
  });
  await setup(env);

  return {
    kept: fs.existsSync(layer),
    disk: found(at),
    left: fs.readdirSync(at).toSorted(),
    // Without any builder the step has no outputs.
    cached:
      fs.existsSync(env.GITHUB_OUTPUT) &&
      fs.readFileSync(env.GITHUB_OUTPUT, "utf8").includes("cached=true"),
    said: lines.join(""),
    unmounted: disks.asked.some((one) => one.route === "/unmount"),
    commands,
    env,
    at,
    lines,
  };
}

function fail(message: string): never {
  throw new Error(message);
}

test("a pull that fails leaves a whole cache as it was", async (t) => {
  const after = await onWhole(t, (line) =>
    line.startsWith("docker buildx create")
      ? fail("toomanyrequests: rate limit")
      : line.startsWith("docker inspect")
        ? fail("no such container")
        : "",
  );
  assert.deepEqual([after.kept, after.disk, after.cached], [true, "whole", false]);
  assert.ok(after.unmounted);
  assert.match(after.said, /::warning::Couldn’t start the builder with the cache for web/);
});

test("a volume that can’t be made leaves a whole cache as it was, with a normal builder", async (t) => {
  const after = await onWhole(t, (line) =>
    line.startsWith("docker volume create")
      ? fail("no space")
      : line.startsWith("docker inspect")
        ? fail("no such container")
        : "",
  );
  assert.deepEqual([after.kept, after.disk, after.cached], [true, "whole", false]);
  assert.equal(after.commands.filter((line) => line.startsWith("docker buildx create")).length, 1);
});

test("a cache is marked whole again only when BuildKit closed it or never ran on it", async (t) => {
  for (const [state, code, disk] of [
    // Running without an answer: it closes the cache, or Docker kills it.
    ["true 0 2026-01-01T00:00:00Z", "1", "whole"],
    ["true 0 2026-01-01T00:00:00Z", "137", "damaged"],
    // Made, but never started.
    ["false 0 0001-01-01T00:00:00Z", "0", "whole"],
    // Ending over and over, on an empty cache too: an error, a panic, a kill.
    ["true 3 2026-01-01T00:00:00Z", "1", "whole"],
    ["false 3 2026-01-01T00:00:00Z", "2", "damaged"],
    ["true 3 2026-01-01T00:00:00Z", "137", "damaged"],
    // An image without BuildKit in it.
    ["false 3 2026-01-01T00:00:00Z", "127", "whole"],
  ] as const) {
    await t.test(`${state}, exit code ${code}`, async (inner) => {
      const after = await onWhole(inner, (line) =>
        line.startsWith("docker buildx create")
          ? fail("timeout")
          : line.includes("RestartCount")
            ? state
            : line.includes("ExitCode")
              ? code
              : "",
      );
      assert.deepEqual([after.kept, after.disk], [true, disk]);
      // Never killed while it may have the cache open.
      const stopped = after.commands.findIndex((line) => line.startsWith("docker stop"));
      const removed = after.commands.findIndex((line) => line.startsWith("docker rm --force"));
      assert.ok(state.includes("0001-") || (stopped >= 0 && stopped < removed));
    });
  }
});

test("a cache BuildKit ends on is thrown away", async (t) => {
  let creates = 0;
  const after = await onWhole(t, (line) =>
    line.startsWith("docker buildx create") && ++creates === 1
      ? fail("exited")
      : line.includes("RestartCount")
        ? "false 3"
        : "",
  );
  assert.deepEqual([after.kept, after.cached, after.left], [false, false, ["state"]]);
  assert.match(after.said, /::warning::BuildKit couldn’t start with the saved cache for web/);
});

test("a job marks the cache whole only when BuildKit ran from start to end", async (t) => {
  const first = "2026-01-01T00:00:00.1Z";
  for (const [what, during, disk] of [
    ["nothing happens", {}, "whole"],
    [
      "Docker starts a killed one again",
      { restarts: 1, started: "2026-01-01T00:05:00.2Z" },
      "damaged",
    ],
    ["Buildx starts a killed one again", { started: "2026-01-01T00:05:00.2Z" }, "damaged"],
  ] as const) {
    await t.test(what, async (inner) => {
      let now = { restarts: 0, started: first };
      let created = false;
      const { env, at, lines } = await onWhole(inner, (line) => {
        created ||= line.startsWith("docker buildx create");
        return line
          .slice(line.indexOf("{{"), line.lastIndexOf("}}") + 2)
          .replace("{{.State.Running}}", String(created))
          .replace("{{.State.ExitCode}}", "0")
          .replace("{{.RestartCount}}", String(now.restarts))
          .replace("{{.State.StartedAt}}", now.started);
      });
      now = { ...now, ...during };
      const saved = fs.readFileSync(env.GITHUB_STATE, "utf8").trim().split("\n");
      const state = Object.fromEntries(
        saved.map((line) => [`STATE_${line.split("=")[0]}`, line.slice(line.indexOf("=") + 1)]),
      );
      await finish({ ...env, ...state });
      assert.equal(found(at), disk);
      assert.equal(lines.join("").includes("::warning::"), disk === "damaged");
    });
  }
});
