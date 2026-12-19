# Keep rustc native even when BuildKit targets the other CPU architecture.
FROM --platform=$BUILDPLATFORM docker.io/library/rust:1.100.0-bookworm AS builder
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN cargo fetch --locked
ARG TARGETARCH
ARG BUILDARCH
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64; gcc=gcc-x86-64-linux-gnu ;; \
      arm64) arch=aarch64; gcc=gcc-aarch64-linux-gnu ;; \
      *) echo "unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && echo "$arch-unknown-linux-gnu" > /target-triple \
 && if [ "$BUILDARCH" != "$TARGETARCH" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends "$gcc" "libc6-dev-${TARGETARCH}-cross" \
      && rm -rf /var/lib/apt/lists/* \
      && rustup target add "$arch-unknown-linux-gnu" \
      && printf '[target.%s-unknown-linux-gnu]\nlinker = "%s-linux-gnu-gcc"\n' "$arch" "$arch" > /usr/local/cargo/config.toml; \
    fi
COPY src ./src
RUN --mount=type=cache,id=subscription-router-${TARGETARCH},target=/src/target,sharing=locked \
    target="$(cat /target-triple)" \
 && cargo build --release --target "$target" --locked \
 && cp "target/$target/release/libagw_plugin_subscription_router.so" /plugin.so

FROM scratch
COPY --from=builder /plugin.so /plugin.so
