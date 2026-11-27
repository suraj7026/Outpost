#!/usr/bin/env bash
set -euo pipefail
export XAUTHORITY=/tmp/outpost-browser/Xauthority
read -r chrome_pid < /tmp/outpost-browser/chrome.pid
kill -0 "$chrome_pid"
[[ -S /tmp/outpost-browser/websocket.sock ]]
xdpyinfo >/dev/null
xprop -root _NET_CLIENT_LIST | grep -Eq '0x[1-9a-f][0-9a-f]*'
/usr/bin/python3 -I -B -S -c '
import socket
with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(1)
    sock.connect("/tmp/outpost-browser/vnc.sock")
    with sock.makefile("rb") as source:
        version = source.read(12)
        assert version == b"RFB 003.008\n"
        sock.sendall(version)
        assert source.read(2) == b"\x01\x01"
        sock.sendall(b"\x01")
        assert source.read(4) == b"\0" * 4
        sock.sendall(b"\x01")
        assert len(source.read(24)) == 24
'
[[ $(curl -s --max-time 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:6080/vnc.html) == 401 ]]
