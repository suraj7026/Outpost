FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG TARGETARCH
RUN set -eu; \
    version=158.0.8127.88-1; \
    case "$TARGETARCH" in \
      amd64) sha=a656b2db00a8cb7f13a1d754f6aad91f84014906452c6dfb7f3ead93035da03b ;; \
      arm64) sha=6c7439981240ba7fb05c3534b4aa3ea3104ce388f300c2bbdf66884f8c554098 ;; \
      *) echo "Unsupported Chrome architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    curl -fsS --proto '=https' --retry 3 \
      "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${version}_${TARGETARCH}.deb" \
      -o /tmp/google-chrome.deb; \
    echo "$sha  /tmp/google-chrome.deb" | sha256sum -c -; \
    apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
      dbus nginx-light novnc openbox python3 python3-websockets tigervnc-standalone-server \
      util-linux x11-utils xauth; \
    rm -f /tmp/google-chrome.deb /etc/apt/sources.list.d/google-chrome.list; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd --gid 10001 browser; \
    useradd --uid 10001 --gid browser --home-dir /data/chrome-profile browser; \
    install -d -m 0700 -o browser -g browser /data/chrome-profile; \
    install -d -m 0755 /etc/opt/chrome/policies/managed

COPY chrome-policy.json /etc/opt/chrome/policies/managed/outpost.json
COPY nginx.conf /etc/nginx/outpost.conf
COPY --chmod=755 entrypoint.sh healthcheck.sh /usr/local/bin/
COPY vnc-bridge.py /usr/local/lib/outpost/vnc-bridge.py

ENV HOME=/data/chrome-profile DISPLAY=:99 SCREEN_WIDTH=1280 SCREEN_HEIGHT=720
USER 10001:10001
EXPOSE 6080
HEALTHCHECK --interval=15s --timeout=3s --start-period=25s CMD ["/usr/local/bin/healthcheck.sh"]
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
