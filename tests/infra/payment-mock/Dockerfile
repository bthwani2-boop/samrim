# check=error=true
FROM wiremock/wiremock:3.13.2-2@sha256:27c4b74404f58ceedc6899f73abdfe228d8f80d5efa4d8bd42d6c155558b677c
ARG BTHWANI_BUILD_SHA
RUN test "${#BTHWANI_BUILD_SHA}" -eq 40 && case "$BTHWANI_BUILD_SHA" in *[!0-9a-f]*) exit 1;; esac
LABEL org.opencontainers.image.revision="$BTHWANI_BUILD_SHA" com.bthwani.source-sha="$BTHWANI_BUILD_SHA"
COPY mappings/ /home/wiremock/mappings/
USER 1000:1000
