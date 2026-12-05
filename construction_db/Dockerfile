# syntax=docker/dockerfile:1

# ---- Build stage ----
# Runs on the CI machine's own architecture (BUILDPLATFORM) and cross-compiles
# for the target (TARGETARCH), so the arm64 image for the t4g server builds at
# native speed instead of under QEMU emulation.
FROM --platform=$BUILDPLATFORM golang:1.25.5-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src

# Download dependencies first so this layer is cached between builds.
COPY go.mod go.sum* ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/api ./cmd/api \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/worker ./cmd/worker

# ---- Runtime stage ----
# Distroless: no shell, no package manager, runs as a non-root user.
# No RUN steps here, so this stage needs no emulation either; buildx picks the
# distroless variant matching each target platform.
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/api /api
# The same image runs the worker with entrypoint /worker (docker-compose.yml).
COPY --from=build /out/worker /worker
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/api"]