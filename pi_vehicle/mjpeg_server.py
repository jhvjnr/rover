#!/usr/bin/env python3
"""MJPEG HTTP preview server. Reads concatenated JPEGs from stdin (rpicam-vid)."""
from __future__ import annotations

import sys
import threading
import time
import socketserver
from http.server import BaseHTTPRequestHandler

BOUNDARY = b"frame"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080

_lock = threading.Lock()
_latest = b""
_cond = threading.Condition(_lock)


def _reader():
    global _latest
    buf = b""
    stdin = sys.stdin.buffer
    while True:
        chunk = stdin.read(4096)
        if not chunk:
            break
        buf += chunk
        while True:
            start = buf.find(b"\xff\xd8")
            if start < 0:
                buf = b""
                break
            end = buf.find(b"\xff\xd9", start + 2)
            if end < 0:
                buf = buf[start:]
                break
            frame = buf[start : end + 2]
            buf = buf[end + 2 :]
            with _cond:
                _latest = frame
                _cond.notify_all()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            body = b"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>rover-pi camera</title>
<style>
  html,body{margin:0;background:#111;color:#eee;font-family:system-ui,sans-serif;height:100%}
  main{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100%;gap:12px}
  img{max-width:100vw;max-height:85vh;background:#000}
  p{opacity:.7;font-size:14px;max-width:40rem;text-align:center}
</style></head><body><main>
<h1>rover-pi</h1>
<img src="/stream.mjpg" alt="camera stream">
<p>Browser MJPEG preview. Higher latency than H.264 UDP/TCP &mdash; use those for FPV timing tests.</p>
</main></body></html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if self.path not in ("/stream.mjpg", "/stream"):
            self.send_error(404)
            return

        self.send_response(200)
        self.send_header(
            "Content-Type",
            "multipart/x-mixed-replace; boundary=%s" % BOUNDARY.decode(),
        )
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

        last = None
        try:
            while True:
                with _cond:
                    _cond.wait(timeout=1.0)
                    frame = _latest
                if not frame or frame is last:
                    continue
                last = frame
                self.wfile.write(b"--" + BOUNDARY + b"\r\n")
                self.wfile.write(b"Content-Type: image/jpeg\r\n")
                self.wfile.write(b"Content-Length: %d\r\n\r\n" % len(frame))
                self.wfile.write(frame)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            return


class ThreadingHTTPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    threading.Thread(target=_reader, daemon=True).start()
    # Wait briefly for first frame
    deadline = time.time() + 15
    while time.time() < deadline:
        with _lock:
            if _latest:
                break
        time.sleep(0.05)
    sys.stderr.write("MJPEG HTTP ready: http://0.0.0.0:%d/\n" % PORT)
    sys.stderr.flush()
    with ThreadingHTTPServer(("0.0.0.0", PORT), Handler) as httpd:
        httpd.serve_forever()


if __name__ == "__main__":
    main()
