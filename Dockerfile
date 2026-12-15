FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip build-essential pkg-config git && rm -rf /var/lib/apt/lists/*
ENV PROTO_HOME=/root/.proto
ENV PATH=/root/.proto/bin:/root/.proto/shims:/root/.cargo/bin:$PATH
# Match .ci/setup/action.yml; tool versions come from .prototools.
ARG TARGETARCH
RUN case "$TARGETARCH" in arm64) triple=aarch64-unknown-linux-gnu ;; amd64) triple=x86_64-unknown-linux-gnu ;; *) exit 1 ;; esac \
    && asset="proto_cli-$triple.tar.xz" \
    && url="https://github.com/moonrepo/proto/releases/download/v0.62.3/$asset" \
    && curl -fsSL "$url" -o "/tmp/$asset" \
    && curl -fsSL "$url.sha256" -o /tmp/proto.sha256 \
    && cd /tmp && sha256sum -c proto.sha256 \
    && mkdir -p /root/.proto/bin /tmp/proto \
    && tar -xJf "$asset" -C /tmp/proto --strip-components=1 \
    && cp /tmp/proto/proto /tmp/proto/proto-shim /root/.proto/bin/
WORKDIR /src
COPY .prototools rust-toolchain.toml ./
RUN proto install bun && proto install rust
COPY . .
RUN proto run bun -- install --frozen-lockfile --network-concurrency=16 --verbose
RUN proto run bun -- run --cwd app build
RUN bash .ci/check.sh cloud-graph \
    && proto run rust -- build --locked --release --no-default-features -p server -p tokamaq-plugin-host --target-dir target/cloud

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home tokamaq \
    && mkdir -p /data /opt/tokamaq/plugins && chown tokamaq:tokamaq /data /opt/tokamaq/plugins
COPY --from=build /src/target/cloud/release/tokamaq-server /usr/local/bin/tokamaq-server
COPY --from=build /src/target/cloud/release/tokamaq-plugin-host /usr/local/bin/tokamaq-plugin-host
COPY --from=build /src/app/dist /opt/tokamaq/web
ENV PORT=3000 TOKAMAQ_WEB_DIR=/opt/tokamaq/web
USER tokamaq
EXPOSE ${PORT}
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD curl --fail --silent "http://127.0.0.1:${PORT}/health" || exit 1
ENTRYPOINT ["tokamaq-server", "--plugins", "/opt/tokamaq/plugins", "--data", "/data/store"]

# Build explicitly with --target volume for a fresh root-owned Fly Volume.
# The standard self-hosted image still starts as UID 10001.
FROM runtime AS volume
USER root
RUN apt-get update && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 packages/server/volume-entrypoint.sh /usr/local/bin/workspace-volume
ENTRYPOINT ["/usr/local/bin/workspace-volume"]

FROM runtime AS default
