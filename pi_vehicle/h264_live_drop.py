#!/usr/bin/env python3
"""Keep the H.264 stream live: never queue lag, never send a truncated frame.

Reads from rpicam-vid, writes to go2rtc. If the consumer (WebRTC / WiFi) is
behind, unread frames are discarded and we resync on the next IDR. Writes are
access-unit atomic so a stalled pipe cannot smudge the picture.
"""
from __future__ import annotations

import fcntl
import os
import select
import signal
import subprocess
import sys
import time

# Large enough for one 1080p IDR. Queueing is limited in software (one AU).
PIPE_BYTES = 256 * 1024
MAX_PARSE = 512 * 1024
VCL_TYPES = {1, 5}


def shrink_pipe(fd: int) -> None:
    try:
        fcntl.fcntl(fd, fcntl.F_SETPIPE_SZ, PIPE_BYTES)
    except OSError:
        pass


def spawn_camera(argv: list[str]) -> tuple[int, subprocess.Popen[bytes]]:
    proc = subprocess.Popen(
        argv,
        stdout=subprocess.PIPE,
        stderr=None,
        bufsize=0,
    )
    assert proc.stdout is not None
    infd = proc.stdout.fileno()
    shrink_pipe(infd)

    def _forward(signum: int, _frame: object | None) -> None:
        proc.send_signal(signum)

    signal.signal(signal.SIGTERM, _forward)
    signal.signal(signal.SIGINT, _forward)
    return infd, proc


def nal_hdr_len(buf: bytes, start: int) -> int:
    if buf.startswith(b"\x00\x00\x00\x01", start):
        return 4
    if buf.startswith(b"\x00\x00\x01", start):
        return 3
    return 0


def nal_type_at(buf: bytes, start: int) -> int:
    hdr = nal_hdr_len(buf, start)
    pos = start + hdr
    if hdr == 0 or pos >= len(buf):
        return -1
    return buf[pos] & 0x1F


def find_start(buf: bytes, offset: int = 0) -> int:
    pos = buf.find(b"\x00\x00\x01", offset)
    if pos < 0:
        return -1
    if pos > 0 and buf[pos - 1] == 0:
        return pos - 1
    return pos


def split_nals(buf: bytes) -> tuple[list[bytes], bytes]:
    starts: list[int] = []
    offset = 0
    while True:
        start = find_start(buf, offset)
        if start < 0:
            break
        starts.append(start)
        offset = start + 3
    if len(starts) < 2:
        return [], buf
    nals = [buf[a:b] for a, b in zip(starts, starts[1:])]
    return nals, buf[starts[-1] :]


class LiveDrop:
    def __init__(self, infd: int, outfd: int) -> None:
        self.infd = infd
        self.outfd = outfd
        self.leftover = b""
        self.prefix: list[bytes] = []
        self.held: bytes | None = None
        self.held_idr = False
        self.out_rest = b""
        self.need_idr = True
        self.dropped = 0
        self.last_log = 0.0

    def log(self) -> None:
        now = time.monotonic()
        if self.dropped and now - self.last_log >= 1.0:
            sys.stderr.write(f"h264_live_drop: skipped {self.dropped} AUs (staying live)\n")
            sys.stderr.flush()
            self.dropped = 0
            self.last_log = now

    def consider(self, au: bytes, is_idr: bool) -> None:
        if self.held is not None:
            self.dropped += 1
            self.need_idr = True
        if self.need_idr and not is_idr:
            self.dropped += 1
            self.held = None
            return
        self.held = au
        self.held_idr = is_idr
        if is_idr:
            self.need_idr = False

    def ingest(self, chunk: bytes) -> None:
        self.leftover += chunk
        if len(self.leftover) > MAX_PARSE:
            self.leftover = self.leftover[-MAX_PARSE:]
            self.prefix.clear()
            self.need_idr = True
        nals, self.leftover = split_nals(self.leftover)
        for nal in nals:
            ntype = nal_type_at(nal, 0)
            if ntype in VCL_TYPES:
                au = b"".join(self.prefix) + nal
                self.prefix.clear()
                self.consider(au, is_idr=(ntype == 5))
                self.write_more()
            else:
                self.prefix.append(nal)
                if len(self.prefix) > 16:
                    self.prefix = self.prefix[-8:]

    def write_more(self) -> None:
        if self.out_rest:
            try:
                n = os.write(self.outfd, self.out_rest)
            except BlockingIOError:
                return
            self.out_rest = self.out_rest[n:]
            if self.out_rest:
                return
            # Finished a delayed (partial) AU write completely — stream is intact.
            self.need_idr = False
            return
        if self.held is None:
            return
        if self.need_idr and not self.held_idr:
            self.held = None
            return
        data = self.held
        self.held = None
        try:
            n = os.write(self.outfd, data)
        except BlockingIOError:
            self.held = data
            return
        if n < len(data):
            self.out_rest = data[n:]
        else:
            self.need_idr = False

    def run(self) -> None:
        while True:
            want_write = bool(self.out_rest or self.held)
            readable, writable, _ = select.select(
                [self.infd],
                [self.outfd] if want_write else [],
                [],
                0.25,
            )
            if self.infd in readable:
                chunk = os.read(self.infd, 65536)
                if not chunk:
                    break
                self.ingest(chunk)
            if self.outfd in writable:
                self.write_more()
            self.log()


def main() -> None:
    camera: subprocess.Popen[bytes] | None = None
    if len(sys.argv) > 1 and sys.argv[1] == "--":
        infd, camera = spawn_camera(sys.argv[2:])
    else:
        infd = sys.stdin.buffer.fileno()

    outfd = sys.stdout.buffer.fileno()
    os.set_blocking(outfd, False)
    shrink_pipe(outfd)

    try:
        LiveDrop(infd, outfd).run()
    finally:
        if camera is not None and camera.poll() is None:
            camera.terminate()
            try:
                camera.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                camera.kill()


if __name__ == "__main__":
    main()
