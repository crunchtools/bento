# Bento -- rules-first inbox triage
# Built on the Hummingbird Python image (Red Hat UBI-based), per constitution I2.
#
# Published by CI only, signed, with SBOM and provenance (S5); rebuilt weekly so
# base errata reach production within a week (S4). This file is the build contract;
# it is never built on a workstation to ship.
#
#   podman build -t quay.io/crunchtools/bento .

FROM quay.io/hummingbird/python:3.14-fips-builder AS lock
USER 0
RUN pip install --no-cache-dir uv==0.13.10
WORKDIR /lock
COPY pyproject.toml uv.lock ./
RUN uv export --frozen --no-dev --no-emit-project \
      --format requirements-txt -o /requirements.txt

# Runtime stage: distroless-style, no shell/dnf needed (Bento makes HTTPS calls to
# the gateway and nothing else), least privilege per O3.
FROM quay.io/hummingbird/python:3.14-fips
USER 0
WORKDIR /app
RUN python3 -m venv /app/venv
ENV PATH="/app/venv/bin:$PATH"
COPY --from=lock /requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --upgrade "pip>=26.2.2" && \
    pip install --no-cache-dir --no-deps -r /tmp/requirements.txt
COPY pyproject.toml README.md ./
COPY src/ ./src/
RUN pip install --no-cache-dir --no-deps .

USER 1001

LABEL name="bento" \
      version="0.1.0" \
      summary="Rules-first, model-fallback inbox triage" \
      description="Labels a Gmail inbox for one-tap mobile triage: deterministic rules, a recipient gate, and decorrelated model consensus, with code holding the only write pen" \
      maintainer="crunchtools.com" \
      url="https://github.com/crunchtools/bento" \
      org.opencontainers.image.source="https://github.com/crunchtools/bento" \
      org.opencontainers.image.description="Rules-first inbox triage" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

ENTRYPOINT ["bento"]
