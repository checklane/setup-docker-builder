<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/checklane-logo-paper.svg">
    <img src=".github/assets/checklane-logo-ink.svg" alt="Checklane" width="240">
  </picture>
</p>

A GitHub Action for [Checklane](https://checklane.sh) Linux x64 runners that sets up a Docker builder (Buildx with BuildKit) whose layers and cache mounts stay between jobs on a Checklane disk. `docker/build-push-action`, `docker/bake-action` and `docker buildx build` use it unchanged. Nothing is downloaded or uploaded as a cache, so `cache-from` and `cache-to` can go.

> **Preview:** Disks are switched on per organization. If your organization does not have them yet, the step warns and sets up a normal builder without a kept cache.

## Quick start

Put `checklane/setup-docker-builder@v1` before your build step and give it a `cache-key`.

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

A new `cache-key` starts with an empty cache. The next job in your repository that uses the same key starts with the layers and cache mounts the last saved job left there.

Plain `docker build` uses Docker's own builder, not this one. Use `docker/build-push-action`, `docker/bake-action` or `docker buildx build`.

## How it works

1. The action mounts the Checklane disk named by `cache-key`.
2. It starts BuildKit with its state on that disk and makes it the current Buildx builder.
3. At the end of the job, the post step removes what was used longest ago if the cache is over `max-cache-size`, stops BuildKit and unmounts the disk.
4. If the job passed and may save, Checklane keeps the disk for later jobs in the repository that use the same `cache-key`.

If BuildKit was killed instead of stopped, its cache may be damaged. The next job throws it away, says so and starts with an empty one.

## Inputs

`cache-key` is required.

- **`cache-key`**: Names the Checklane disk for this builder (1 to 128 characters on one line). Use one key per image or group of images built in the same job. Because it names a disk, do not use the same key in `checklane/disk`.
- **`max-cache-size`**: The most cache to keep, in GiB. BuildKit removes what was used longest ago, after builds and at the end of the job. Default is `20`.
- **`commit`**: When the job's cache changes are saved for later jobs, if the job passes and may save.
  - `true` (default): always save changes.
  - `false`: never save changes. The job reads the cache and its writes are dropped.
  - `if-missing`: save only when the disk started empty.
- **`platforms`**: Target platforms the builder says it builds for. Rarely needed; pass `platforms` to your build step instead.
- **`buildkit-version`**: BuildKit version to run, such as `v0.35.2`. Defaults to Docker's stable release.
- **`buildx-version`**: Buildx version to install, such as `v0.39.1` or `latest`. Defaults to the version already on the runner.
- **`driver-opts`**: Options for Buildx's `docker-container` driver, one per line.
- **`max-parallelism`**: Build steps BuildKit runs at once. No limit by default.

## Outputs

- **`name`**: The name of the Buildx builder created by the step.
- **`cached`**: `true` when the builder started with a cache an earlier job left.

## Examples

The workflow snippets below go under `steps:` in a job running on Checklane after checkout.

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

### Cache mounts in your Dockerfile

BuildKit cache mounts (`RUN --mount=type=cache`) are kept on the disk between jobs along with image layers.

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build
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

### Read-only jobs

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

### Replacing docker/setup-buildx-action with a gha cache

Replace `docker/setup-buildx-action` with `checklane/setup-docker-builder` and drop `cache-from` and `cache-to`.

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

## Switching from useblacksmith/setup-docker-builder

- Keep `cache-key`, `platforms`, `buildkit-version`, `buildx-version`, `driver-opts` and `max-parallelism`.
- Drop `nofallback`, `github-token` and `skip-integrity-check`.
- Rename `max-cache-size-mb` to `max-cache-size` and convert the value to GiB (for example, `max-cache-size: 20`).
- Replace `useblacksmith/build-push-action` with `docker/build-push-action@v7`.

## Build secrets

Pass build secrets with BuildKit secret mounts (`--mount=type=secret`), never as build args or files copied into a layer. Layers stay in the cache that later jobs in the repository start with, including pull requests from forks.

## Limits and disk rules

Each `cache-key` is stored on a Checklane disk, so the disk rules apply here too.

- **Linux x64 runners only, not in container jobs.** Works on `checklane-2vcpu`, `checklane-4vcpu` and other Checklane Linux x64 runners. In a job with `container:` it can't use a disk.
- **4 disks per job.** Each `cache-key` takes one of the job's 4 disks, alongside any `checklane/disk` steps.
- **Separate keys for parallel jobs.** When jobs with the same `cache-key` overlap, each works on its own copy of the cache and every save replaces the one before it. Changes are never merged. Give parallel jobs that build different images different keys, or use `commit: false` to choose which job saves.
- **What saves.** Passed jobs on any branch save by default; admins can limit a repository to the default branch on the [Caching page](https://checklane.sh/caching). Failed or cancelled jobs and pull requests from forks never save.
- **Repository storage limit.** Repositories start with 25 GiB for all disks together (up to 500 GiB on the Caching page). With several keys in one repository, their `max-cache-size` values together should fit inside the repository's limit.
- **Price and retention.** Disk storage is $0.35 per GiB a month, measured every hour and paid from credit (not free minutes). A disk unused for 7 days is deleted.

See [checklane/disk limits](https://github.com/checklane/disk#limits) for the rest of the disk rules, including what saves, branch restrictions, overlapping jobs and billing.

## Off Checklane or without a disk

Off Checklane, or when a disk cannot be mounted (for example, without preview enabled, without credit or over the 4-disk limit), the action warns and sets up a normal builder without a kept cache. **The action never fails your job.**

## FAQ

### How do I sign in to a private registry?

Use `docker/login-action@v4` before your build step as usual. Images from Docker Hub are pulled through Checklane's mirror as before.

### How do I start with an empty cache?

Use a new `cache-key`, such as `web-v2`.

### Do I need a separate save step?

No. The action's post step prunes the cache to `max-cache-size`, stops BuildKit and unmounts the disk. Checklane saves it if the job passes and may save.

## Development

See [AGENTS.md](AGENTS.md) for how the action works, local commands and contribution rules.

## License

[MIT](LICENSE)
