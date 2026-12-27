# Bento -- rules-first inbox triage
# Built on the Hummingbird Python image (Red Hat UBI-based), per constitution I2.
#
# Published by CI only, signed, with SBOM and provenance (S5); rebuilt weekly so
# base errata reach production within a week (S4). This file is the build contract;
# it is never built on a workstation to ship.
#
#   podman build -t quay.io/crunchtools/bento .

# Build stage: has the shell and build tools. Everything is built here -- the runtime
# image is distroless (no shell), so nothing can be built there.
FROM quay.io/hummingbird/python:3.14-fips-builder@sha256:89aeb91db37651d0b7f72ca32c8b45ba2cce9c9b93bb3bd07f2147baf25ee15f AS build
USER 0
WORKDIR /app
RUN pip install --no-cache-dir uv==0.13.10
COPY pyproject.toml uv.lock README.md ./
COPY src/ ./src/
# Resolve exactly the locked runtime deps, then build a self-contained venv with an
# exact pip (S1) and install those deps and the app into it, no-deps so only the
# lockfile decides what lands. The venv's interpreter is /usr/sbin/python3, which the
# runtime image also carries at the same path, so the venv is portable as-is.
RUN uv export --frozen --no-dev --no-emit-project \
      --format requirements-txt -o /tmp/requirements.txt \
 && python3 -m venv /app/venv \
 && /app/venv/bin/pip install --no-cache-dir "pip==26.2.2" \
 && /app/venv/bin/pip install --no-cache-dir --no-deps -r /tmp/requirements.txt \
 && /app/venv/bin/pip install --no-cache-dir --no-deps .

# The data directory the inbox store writes to. Created here (the runtime image is
# distroless and has no shell to mkdir), owned by the unprivileged runtime user, and
# declared a VOLUME below so a podman run gets a persistent, writable mount point.
RUN mkdir -p /data && chown 1001:0 /data && chmod 0770 /data

# Runtime stage: distroless, no shell/dnf (Bento makes HTTPS calls to the gateway and
# nothing else), least privilege per O3. It carries only the prebuilt venv.
FROM quay.io/hummingbird/python:3.14-fips@sha256:b2c472a1cf65ac498fac98fae917183e564696162e562251a4d15cb11da2feb6
WORKDIR /app
COPY --from=build /app/venv /app/venv
# The inbox server's static assets and the browser extension it hands out. These are
# data the entrypoint serves (O1), not code in the venv, so they are copied straight
# from the build context. The default asset paths in bento.serve point here.
COPY web/static/ /app/web/
COPY extension/chrome/ /app/extension/chrome/
COPY --from=build --chown=1001:0 /data /data
ENV PATH="/app/venv/bin:$PATH"
# The server defaults to loopback for safety when run directly; inside the container it
# must listen on all interfaces to be reachable through the published port. Exposure is
# kept local by scoping that port to host loopback (see the README).
ENV BENTO_HOST="0.0.0.0"
USER 1001
VOLUME ["/data"]

LABEL name="bento" \
      version="0.2.1" \
      summary="Rules-first, model-fallback inbox triage" \
      description="Labels a Gmail inbox for one-tap mobile triage: deterministic rules, a recipient gate, and decorrelated model consensus, with code holding the only write pen" \
      maintainer="crunchtools.com" \
      url="https://github.com/crunchtools/bento" \
      org.opencontainers.image.source="https://github.com/crunchtools/bento" \
      org.opencontainers.image.description="Rules-first inbox triage" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

ENTRYPOINT ["bento"]
# Default to the inbox server, so one `podman run -p 127.0.0.1:8765:8765 <image>` starts
# Bento. Any other subcommand (draft, run, measure) overrides this.
CMD ["serve"]
