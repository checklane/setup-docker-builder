<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/checklane/setup-docker-builder/main/.github/assets/checklane-logo-paper.svg">
    <img src="https://raw.githubusercontent.com/checklane/setup-docker-builder/main/.github/assets/checklane-logo-ink.svg" alt="Checklane" width="240">
  </picture>
</p>

# Docker layer caching on disk for GitHub Actions

Instead of exporting and importing layers through `cache-from` and `cache-to` on every run, `checklane/setup-docker-builder` runs BuildKit on a mounted [Checklane disk](https://github.com/checklane/disk). Image layers and BuildKit cache mounts (`RUN --mount=type=cache`) stay on disk between jobs, with nothing to download or upload. Your `docker/build-push-action`, `docker/bake-action` and `docker buildx build` steps work unchanged.

This action is for jobs on [Checklane](https://checklane.sh) Linux x64 runners. Checklane runs your GitHub Actions on faster machines for 75% less than GitHub. You pay $0.001 per vCPU-minute, billed by the second, with 3,000 free minutes a month. To use this action, [set up a Checklane account](https://checklane.sh/docs) and point `runs-on` at a Checklane runner.

> **Preview:** [Checklane disks](https://checklane.sh/docs/caching/disks) are in preview and switched on per organization. Disk storage is $0.35 per GiB a month from prepaid credit (free minutes don't pay for disks). Without preview access, without credit, or off Checklane, the step warns and sets up a normal builder with no saved cache.

## Quick start

Add `checklane/setup-docker-builder@v1` before your build step and give it a `cache-key`.

```yaml
jobs:
  image:
    runs-on: checklane-4vcpu
    steps:
      - uses: actions/checkout@v7
      - uses: checklane/setup-docker-builder@v1
        with:
          cache-key: web
      - uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/acme/web:latest
```

A new `cache-key` starts with an empty cache. The next job in your repository that uses the same key starts with the layers and cache mounts the last job to save left there.

Plain `docker build` uses Docker's default builder instead of this one. Use `docker/build-push-action`, `docker/bake-action` or `docker buildx build`.

## How it works

1. The action mounts the Checklane disk named by `cache-key`.
2. It starts BuildKit with its state on that disk and makes it the active Buildx builder.
3. At the end of the job, the post step prunes the least recently used entries if the cache is over `max-cache-size`, stops BuildKit and unmounts the disk.
4. If the job passed and is allowed to save, Checklane keeps the disk for later jobs in the repository that use the same `cache-key`.

If BuildKit was killed instead of stopped cleanly, its cache may be damaged. The next job discards it, logs a warning and starts with an empty cache.

## Inputs

`cache-key` is required.

- **`cache-key`**: Names the Checklane disk for this builder (1 to 128 characters on one line). Use one key per image or group of images built in the same job. Because it names a Checklane disk, don't reuse a key from `checklane/disk`.
- **`max-cache-size`**: Maximum cache size in GiB (default: `20`). BuildKit prunes the least recently used entries after builds and at the end of the job.
- **`commit`**: Controls when cache changes are saved, as long as the job passes and is allowed to save (see [Limits and disk rules](#limits-and-disk-rules)).
  - `true` (default): always save changes.
  - `false`: never save changes. The job reads the cache and its writes are dropped.
  - `if-missing`: save only when the disk started empty and no other job saved it in the meantime.
- **`platforms`**: Target platforms the builder advertises. Rarely needed; pass `platforms` to your build step instead.
- **`buildkit-version`**: BuildKit version to run, such as `v0.35.2`. Defaults to Docker's stable release.
- **`buildx-version`**: Buildx version to install, such as `v0.39.1` or `latest`. Defaults to the version already on the runner.
- **`driver-opts`**: Extra options for Buildx's `docker-container` driver, one per line.
- **`max-parallelism`**: Maximum number of build steps BuildKit runs at once. Unlimited by default.

## Outputs

- **`name`**: Name of the Buildx builder created by the step.
- **`cached`**: `true` when the builder started with a cache from an earlier job.

## Examples

Add these snippets under `steps:` after checkout on a Checklane runner.

### Replacing docker/setup-buildx-action with a gha cache

Replace `docker/setup-buildx-action` with `checklane/setup-docker-builder` and remove `cache-from` and `cache-to`.

Before:

```yaml
- uses: docker/setup-buildx-action@v4
- uses: docker/build-push-action@v7
  with:
    push: true
    tags: ghcr.io/acme/web:latest
    cache-from: type=gha
    cache-to: type=gha,mode=max
```

After:

```yaml
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: web
- uses: docker/build-push-action@v7
  with:
    push: true
    tags: ghcr.io/acme/web:latest
```

### Cache mounts in your Dockerfile

BuildKit cache mounts (`RUN --mount=type=cache`) stay on the disk between jobs alongside image layers.

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build
```

### Several images in one job

One `cache-key` can hold the cache for multiple images built in the same job.

```yaml
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: services
- uses: docker/build-push-action@v7
  with:
    context: ./api
    push: true
    tags: ghcr.io/acme/api:latest
- uses: docker/build-push-action@v7
  with:
    context: ./worker
    push: true
    tags: ghcr.io/acme/worker:latest
```

### With docker/bake-action

`docker/bake-action` uses the builder as set up.

```yaml
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: app
- uses: docker/bake-action@v7
  with:
    push: true
```

### Load an image to run in the same job

Set `load: true` to load the built image into the runner's Docker daemon so later steps can run it.

```yaml
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: web
- uses: docker/build-push-action@v7
  with:
    load: true
    tags: web:test
- run: docker run --rm web:test npm test
```

### Another platform

Add `docker/setup-qemu-action` before `checklane/setup-docker-builder` and pass `platforms` on the build step. Non-native platforms run under emulation, so those builds are slower.

```yaml
- uses: docker/setup-qemu-action@v4
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: web-multi
- uses: docker/build-push-action@v7
  with:
    platforms: linux/amd64,linux/arm64
    push: true
    tags: ghcr.io/acme/web:latest
```

### Jobs that don't save

Use `commit: false` on jobs that should read the cache without replacing it.

```yaml
- uses: checklane/setup-docker-builder@v1
  with:
    cache-key: web
    commit: false
- uses: docker/build-push-action@v7
  with:
    load: true
    tags: web:pr
```

## Switching from useblacksmith/setup-docker-builder

- Keep `cache-key`, `platforms`, `buildkit-version`, `buildx-version`, `driver-opts` and `max-parallelism`.
- Remove `nofallback`, `github-token` and `skip-integrity-check`.
- Rename `max-cache-size-mb` to `max-cache-size` and convert the value to GiB (for example, `max-cache-size: 20`).
- Replace `useblacksmith/build-push-action` with `docker/build-push-action@v7`.

## Build secrets

Pass build secrets with BuildKit secret mounts (`--mount=type=secret`), never as build args or files copied into a layer. Layers stay in the cache that later jobs in the repository start with, including pull requests from forks.

## Limits and disk rules

Each `cache-key` is stored on a Checklane disk, so the disk rules apply here too.

- **Linux x64 runners only, not in container jobs.** Works on `checklane-2vcpu`, `checklane-4vcpu` and other Checklane Linux x64 runners. Jobs with `container:` can't mount a disk.
- **4 disks per job.** Each `cache-key` counts as one of the job's 4 disks, alongside any `checklane/disk` steps.
- **Separate keys for parallel jobs.** When jobs with the same `cache-key` overlap, each works on its own copy as last saved when it started. The last job to finish wins: its save replaces the ones before. Changes are never merged. Give parallel jobs that build different images separate keys, or use `commit: false` on jobs that shouldn't save.
- **What saves.** Passed jobs on any branch save by default (in `push`, `pull_request`, `merge_group`, `schedule` and `workflow_dispatch` runs), so anyone who can push a branch can change what later jobs start with. Admins can restrict a repository to **Only the default branch** under **Saved by** on the [Caching page](https://checklane.sh/caching). Failed or cancelled jobs, pull requests from forks and runs started by `pull_request_target`, `issue_comment` or `workflow_run` never save, though they still start with the cache.
- **Repository storage limit.** Repositories start with 25 GiB for all disks together (an admin can set up to 500 GiB on the Caching page). At the limit, **Keep going** (default) removes the disks used longest ago; **Stop** keeps what is there and saves no more. With several keys in one repository, make sure their combined `max-cache-size` fits inside the repository's limit.
- **Price and retention.** Disk storage is $0.35 per GiB a month from the first GiB, with no free allowance. It is measured hourly and paid from credit (not free minutes). Without credit, the step warns and sets up a normal builder without a saved cache. A disk no job has used for 7 days is deleted.
- **Not a backup.** Each disk lives on one Checklane server and can be lost with it.

See the [persistent disks docs](https://checklane.sh/docs/caching/disks) and [checklane/disk limits](https://github.com/checklane/disk#limits) for the full disk rules.

## Off Checklane or without a disk

Off Checklane, or when a disk can't be mounted (for example, without preview access, without credit or over the 4-disk limit), the action warns and sets up a normal builder without a saved cache. **The action never fails your job.**

## FAQ

### How do I sign in to a private registry?

Use `docker/login-action@v4` before your build step as usual. Images from Docker Hub still pull through Checklane's mirror.

### How do I start with an empty cache?

Use a new `cache-key`, such as `web-v2`.

### Do I need a separate save step?

No. The post step prunes the cache to `max-cache-size`, stops BuildKit and unmounts the disk. If the job passes and is allowed to save, Checklane keeps it.

## Development

See [AGENTS.md](https://github.com/checklane/setup-docker-builder/blob/main/AGENTS.md) for how the action works, local commands and contribution rules.

## License

[MIT](https://github.com/checklane/setup-docker-builder/blob/main/LICENSE)
