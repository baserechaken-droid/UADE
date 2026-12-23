#!/usr/bin/env python3
"""
Real pseudo-terminal (PTY) bridge for UADE using Python stdlib pty/termios.
Supports interactive REPLs (python3, node), resize (TIOCSWINSZ), and raw control keys.
Protocol:
  stdout -> JSON lines: {"type":"data","text":"..."} or {"type":"exit","code":0}
  stdin  -> JSON lines: {"type":"input","data":"..."} or {"type":"resize","cols":80,"rows":24} or {"type":"signal","sig":"INT"}
"""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import threading

out_lock = threading.Lock()


def emit(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def set_winsize(fd, rows, cols):
    try:
        rows = max(4, min(200, int(rows)))
        cols = max(20, min(400, int(cols)))
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except Exception:
        pass


def main():
    cwd = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 100
    rows = int(sys.argv[3]) if len(sys.argv) > 3 else 28

    pid, master_fd = pty.fork()
    if pid == 0:
        try:
            os.chdir(cwd)
        except Exception:
            pass
        os.environ.setdefault("TERM", "xterm-256color")
        os.environ["PS1"] = "\\[\\e[36m\\]uade\\[\\e[0m\\]:\\[\\e[34m\\]\\w\\[\\e[0m\\]$ "
        os.execvp("/bin/bash", ["/bin/bash", "--noprofile", "--norc", "-i"])
        os._exit(127)

    set_winsize(master_fd, rows, cols)

    stop_flag = threading.Event()

    def stdin_reader():
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                t = msg.get("type")
                if t == "input":
                    data = str(msg.get("data", ""))
                    if data:
                        os.write(master_fd, data.encode("utf-8", errors="replace"))
                elif t == "resize":
                    set_winsize(master_fd, msg.get("rows", rows), msg.get("cols", cols))
                elif t == "signal":
                    sig = msg.get("sig", "INT")
                    try:
                        os.killpg(os.getpgid(pid), signal.SIGINT if sig == "INT" else signal.SIGTERM)
                    except Exception:
                        try:
                            os.kill(pid, signal.SIGINT if sig == "INT" else signal.SIGTERM)
                        except Exception:
                            pass
        except Exception:
            pass

    reader = threading.Thread(target=stdin_reader, daemon=True)
    reader.start()

    exit_code = 0
    try:
        while not stop_flag.is_set():
            r, _, _ = select.select([master_fd], [], [], 0.1)
            if master_fd in r:
                try:
                    chunk = os.read(master_fd, 4096)
                except OSError as e:
                    if e.errno == errno.EIO:
                        break
                    raise
                if not chunk:
                    break
                emit({"type": "data", "text": chunk.decode("utf-8", errors="replace")})
            waited_pid, status = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                exit_code = os.waitstatus_to_exitcode(status)
                # Drain any remaining bytes
                try:
                    while True:
                        r2, _, _ = select.select([master_fd], [], [], 0.05)
                        if not r2:
                            break
                        c = os.read(master_fd, 4096)
                        if not c:
                            break
                        emit({"type": "data", "text": c.decode("utf-8", errors="replace")})
                except Exception:
                    pass
                break
    finally:
        try:
            os.close(master_fd)
        except Exception:
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except Exception:
            pass
        emit({"type": "exit", "code": exit_code})


if __name__ == "__main__":
    main()
