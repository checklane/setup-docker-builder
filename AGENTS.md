# checklane/setup-docker-builder

The GitHub Action `uses: checklane/setup-docker-builder@v1`. It sets up a Docker builder
whose layers and cache mounts stay between jobs, on a disk of Checklane's runners. Docker's
own `docker/build-push-action`, `docker/bake-action` and `docker buildx build` use it
unchanged. Write everything here as if Checklane's customers read it.

## How it works

1. `main` (`src/main.ts` → `src/setup.ts`) asks the machine for the disk of `cache-key`,
   the way `checklane/disk` does (its AGENTS.md has the machine's API), mounted at
   `/var/lib/checklane-builder/<builder>`. A disk keeps a folder for each path, so that
   path must stay the same for a key.
2. It makes the Docker volume Buildx keeps a builder's state in
   (`buildx_buildkit_<builder>0_state`) a bind of `state/` on the disk, then has Buildx
   create an ordinary `docker-container` builder of that name. BuildKit so runs on the disk,
   and everything else about the builder is Docker's.
3. `post` (`src/post.ts` → `src/finish.ts`) prunes the cache to `max-cache-size` when the disk
   holds more, stops BuildKit, marks the state closed and unmounts the disk. The machine
   keeps the disk after a job that succeeded, by `checklane/disk`'s rules.

**A saved cache is whole or thrown away.** BuildKit writes `cache.db` without waiting for the
disk (`NoSync`), so a copy from while it ran, or after a kill, can be damaged without
BuildKit noticing. `closed.json` beside the state says BuildKit ended by itself. It is
removed before BuildKit starts and written only after a clean stop (exit code 0, or 1 in
versions that call the signal an error). State without it is deleted.

The BuildKit that stops must also be the run that started with the job. One killed during a
build runs again by the end of the job and stops cleanly, on a cache that may be damaged.
Compare `StartedAt`, not only `RestartCount`: Docker's restart policy raises the count, but
the next `docker buildx` command starts a stopped BuildKit too, and that leaves it at 0.

**A whole cache is only thrown away for its own fault:** when BuildKit ran on it, ended, and
starts on an empty one. When the image can't be pulled or the volume can't be made,
BuildKit never touched it: the mark goes back and the next job finds it whole.

Known gap, for after v1: when BuildKit is killed while it opens a saved cache, then keeps
ending with an error, and doesn't start on an empty one either, the saved cache goes back
marked whole. `giveUp` only sees the last exit code, not the kill before it.

**The config is the machine's plus ours.** Checklane's machines write
`~/.docker/buildx/buildkitd.default.toml` with their mirror of Docker Hub. Buildx ignores
that file once it is given a config, so `buildkitConfig` copies it and adds the cache's
limit. BuildKit's own cleaning rules are replaced: they drop cache mounts unused for two
days.

## Rules

- **Never fail the job.** Without a disk, warn and set up a normal builder. Without a
  builder, warn: Docker builds with its default one.
- **No runtime dependencies.** `dist/` is plain `tsc` output.
- **`dist/` is committed.** Run `pnpm build` after changing `src/`; CI fails when it is out of
  date.
- **Words people read** say what happens to the user's job and what to do about it.

## Commands

```sh
pnpm install
pnpm check    # typecheck, lint, format check and tests
pnpm format   # fix formatting
pnpm build    # write dist/
```

Node 24 runs the TypeScript tests directly, so source files import each other with `.ts`
extensions and use only erasable syntax. Lint is oxlint, formatting is oxfmt.

## Workflows

- `ci.yml`: types, lint, formatting, tests, `dist/` up to date, and the action off
  Checklane.
- `e2e.yml`: the action on Checklane's runners. One job fills a cache (load, push, bake,
  another platform), two more build from it.
- `release.yml`, by hand: tags a version and moves the major tag to it.

Actions are pinned to a commit with the version in a comment.

## Commits and pull requests

Conventional Commits: `type(scope): summary`, lower-case, imperative, no trailing period.
Never put customer data here: no customer names, repositories, organizations or logs.
