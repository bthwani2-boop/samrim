# check=error=true
FROM golang:1.27.4-alpine@sha256:0a5f7fe796599ff487605987432e7619ae45beeb2fba4c2ce0b907879932aebf AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOWORK=off GOCACHE=/root/.cache/go-build
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download && go mod verify
COPY backend/cmd/ ./cmd/
COPY backend/internal/ ./internal/
RUN --mount=type=cache,target=/root/.cache/go-build go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/dsh ./cmd/dsh

FROM alpine:3.22.8@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS runtime
RUN apk upgrade --no-cache
WORKDIR /app
COPY --from=build /out/dsh /usr/local/bin/dsh
COPY --from=build /usr/local/go/lib/time/zoneinfo.zip /usr/share/zoneinfo.zip
ENV ZONEINFO=/usr/share/zoneinfo.zip
COPY database/schema/ /app/database/schema/
USER 65532:65532
EXPOSE 8080 3344
ENTRYPOINT ["/usr/local/bin/dsh"]

# Explicit local-source target; never claim a committed source revision.
FROM runtime AS live
LABEL org.opencontainers.image.revision="" com.bthwani.source-sha="" com.bthwani.source-mode="local-worktree"

# Default target preserves the exact-commit admission contract.
FROM runtime AS committed
ARG BTHWANI_BUILD_SHA
RUN test "${#BTHWANI_BUILD_SHA}" -eq 40 && case "$BTHWANI_BUILD_SHA" in *[!0-9a-f]*) exit 1;; esac
LABEL org.opencontainers.image.revision="$BTHWANI_BUILD_SHA" com.bthwani.source-sha="$BTHWANI_BUILD_SHA"
