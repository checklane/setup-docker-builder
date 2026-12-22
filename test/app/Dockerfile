# A small multi-stage build with a cache mount, for the end-to-end test. RUN
# in the build stage counts the jobs whose builds used the cache mount.
FROM alpine:3.22 AS build
ARG RUN=none
RUN echo "$RUN" > /run-id
RUN --mount=type=cache,target=/cache echo "$RUN" >> /cache/runs && cp /cache/runs /runs

FROM alpine:3.22
COPY --from=build /run-id /runs /
COPY message /message
CMD ["cat", "/message", "/run-id"]
