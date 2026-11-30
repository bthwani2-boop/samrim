# check=error=true
FROM wiremock/wiremock:3.13.2-3@sha256:d737d2de3664a7e1bf96f73a7bd48a0d47d61988f7ca88a6e51ea44b8c1f687d
ARG BTHWANI_BUILD_SHA
RUN test "${#BTHWANI_BUILD_SHA}" -eq 40 && case "$BTHWANI_BUILD_SHA" in *[!0-9a-f]*) exit 1;; esac
LABEL org.opencontainers.image.revision="$BTHWANI_BUILD_SHA" com.bthwani.source-sha="$BTHWANI_BUILD_SHA"
COPY mappings/ /home/wiremock/mappings/
USER 1000:1000
