# syntax=docker/dockerfile:1

# ---- Build stage ----
# Runs on the CI machine's own architecture (BUILDPLATFORM) and cross-compiles
# for the target (TARGETARCH), so the arm64 image for the t4g server builds at
# native speed instead of under QEMU emulation.
FROM --platform=$BUILDPLATFORM golang:1.25.11-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src

# Download dependencies first so this layer is cached between builds.
COPY go.mod go.sum* ./
RUN go mod download

COPY . .
RUN for cmd in api worker migrate restorecheck; do \
      CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/$cmd ./cmd/$cmd || exit 1; \
    done

# ---- Runtime stage ----
# Distroless: no shell, no package manager, runs as a non-root user.
# No RUN steps here, so this stage needs no emulation either; buildx picks the
# distroless variant matching each target platform.
FROM gcr.io/distroless/static-debian12:nonroot
# The RDS certificate authorities, for DATABASE_URL's sslmode=verify-full
# (DEPLOY D4). Pinned by checksum: when AWS changes the bundle the build fails
# on purpose; deploy/RUNBOOK.md says how to update the pin.
ADD --chmod=644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
COPY --from=build /out/api /api
# The same image runs the worker (entrypoint /worker), the migrations
# (/migrate, DEPLOY D3) and the restore drill's check (/restorecheck, G38).
COPY --from=build /out/worker /worker
COPY --from=build /out/migrate /migrate
COPY --from=build /out/restorecheck /restorecheck
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/api"]
