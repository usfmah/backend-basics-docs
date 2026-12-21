## Package the same program you tested

An image consists of filesystem layers and runtime settings. A container is an isolated process started from an image, sharing the host kernel. Files created inside its writable layer may disappear with the container. Put durable state in dedicated services and keep secrets out of build layers.

## Build and inspect

In `docuflow-lab` use the [events checkpoint](/lesson/events) code with Docker Engine and Compose v2. Add Dockerfile, .dockerignore and openapi.json from the release panel in the next lesson. OpenAPI describes the methods, paths, parameters and request bodies a client may send. A schema documents a promise. Tests still need to exercise it. Check that PUT content requires text and the events path uses GET.

```bash
source local.sh
npm test
docker build -t docuflow:lab .
docker run --rm --entrypoint node docuflow:lab -p 'process.getuid()'
docker compose config --services
```

Expect nine tests, a successful image build, a nonzero user ID and the services db, cache and s3 in any order. The builder installs locked dependencies, compiles and removes development packages. The second stage copies runtime files into an unprivileged account. A missing migration directory in that stage would break release even if tests passed.

## Trace one connection

A container's loopback points back to itself. In a Compose network the database is reachable as db on 5432. The host reaches the same process through the published port 56432. The local.sh variables target tools running on the host. Passing them unchanged to a bridged app container will fail. A signed URL also needs a hostname the downloading client can reach.

On a Linux development host only, keep Compose running and use host networking for a loopback smoke test. Run in the same sourced shell after migration.

```bash
docker run --rm --network host -e BIND=127.0.0.1 -e PORT=3300 -e DATABASE_URL -e REDIS_URL -e BUCKET -e S3_ENDPOINT -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_REGION docuflow:lab
```

In another terminal request `curl -fsS http://127.0.0.1:3300/health/ready`. Expect ready. Stop the container with Ctrl+C. Why avoid host networking as the default? It removes network namespace isolation. The public deployment uses a private bridge and a reverse proxy.
