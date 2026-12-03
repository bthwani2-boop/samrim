# check=error=true
FROM wiremock/wiremock:3.13.2-3-alpine@sha256:7be05f41e166f743cbe876e7a8fffa533dd0e6b073c44b279796bd882bd055da
USER root
RUN apk upgrade --no-cache && apk add --no-cache curl
LABEL org.opencontainers.image.revision="" com.bthwani.source-sha="" com.bthwani.source-mode="local-worktree"
COPY mappings/ /home/wiremock/mappings/
USER 1000:1000
