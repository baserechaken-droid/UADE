#!/usr/bin/env python3
"""
Real interactive Python debugger bridge for UADE using stdlib bdb.
Communicates using newline-delimited JSON over stdin/stdout.
"""
import bdb
import io
import json
import os
import queue
import sys
import threading
import traceback

lock = threading.Lock()
command_queue: "queue.Queue[dict]" = queue.Queue()
current_frame = None
debugger_ref = None
real_stdout = sys.stdout
real_stderr = sys.stderr


def emit(payload):
    with lock:
        real_stdout.write(json.dumps(payload, default=str) + "\n")
        real_stdout.flush()


class StreamRedirect(io.TextIOBase):
    def __init__(self, kind):
        self.kind = kind

    def write(self, s):
        if s:
            emit({"type": self.kind, "text": s})
        return len(s)

    def flush(self):
        pass


def serialize_vars(frame):
    out = []
    seen = set()
    for name, val in list(frame.f_locals.items())[:80]:
        if name.startswith("__") and name.endswith("__"):
            continue
        seen.add(name)
        try:
            rep = repr(val)
            if len(rep) > 180:
                rep = rep[:177] + "..."
            out.append({"name": str(name), "value": rep, "type": type(val).__name__, "scope": "local"})
        except Exception as e:
            out.append({"name": str(name), "value": f"<unprintable: {e}>", "type": "unknown", "scope": "local"})
    for name, val in list(frame.f_globals.items())[:60]:
        if name in seen or (name.startswith("__") and name.endswith("__")):
            continue
        if callable(val) and getattr(val, "__module__", None) is None:
            continue
        if type(val).__name__ in ("module", "function", "type"):
            continue
        try:
            rep = repr(val)
            if len(rep) > 180:
                rep = rep[:177] + "..."
            out.append({"name": str(name), "value": rep, "type": type(val).__name__, "scope": "global"})
        except Exception:
            pass
    return out


def serialize_stack(frame, target_dir):
    frames = []
    f = frame
    idx = 0
    while f is not None and idx < 20:
        filename = os.path.abspath(f.f_code.co_filename)
        if filename.startswith(target_dir) or idx == 0:
            rel = os.path.relpath(filename, target_dir) if filename.startswith(target_dir) else os.path.basename(filename)
            frames.append({
                "index": idx,
                "file": rel,
                "line": f.f_lineno,
                "function": f.f_code.co_name,
            })
        f = f.f_back
        idx += 1
    return frames


class UADEDebugger(bdb.Bdb):
    def __init__(self, target_dir, entry_file, breakpoints):
        super().__init__()
        self.target_dir = os.path.abspath(target_dir)
        self.entry_file = os.path.abspath(entry_file)
        self.stop_on_entry = True
        self.apply_breakpoints(breakpoints)

    def apply_breakpoints(self, bp_map):
        self.clear_all_breaks()
        for rel_file, lines in (bp_map or {}).items():
            abs_file = os.path.abspath(os.path.join(self.target_dir, rel_file))
            if not abs_file.startswith(self.target_dir + os.sep):
                continue
            for line in lines:
                try:
                    self.set_break(abs_file, int(line))
                except Exception:
                    pass

    def _should_pause_here(self, frame):
        fn = os.path.abspath(frame.f_code.co_filename)
        if not fn.startswith(self.target_dir):
            return False
        if self.stop_on_entry and fn == self.entry_file:
            self.stop_on_entry = False
            return True
        return True

    def _wait_for_command(self, frame):
        global current_frame
        current_frame = frame
        fn = os.path.abspath(frame.f_code.co_filename)
        rel = os.path.relpath(fn, self.target_dir) if fn.startswith(self.target_dir) else os.path.basename(fn)
        emit({
            "type": "paused",
            "file": rel,
            "line": frame.f_lineno,
            "function": frame.f_code.co_name,
            "frames": serialize_stack(frame, self.target_dir),
            "variables": serialize_vars(frame),
        })

        while True:
            cmd_obj = command_queue.get()
            cmd = cmd_obj.get("cmd")
            if cmd == "continue":
                self.set_continue()
                return
            elif cmd == "step_over":
                self.set_next(frame)
                return
            elif cmd == "step_into":
                self.set_step()
                return
            elif cmd == "step_out":
                self.set_return(frame)
                return
            elif cmd == "stop":
                self.set_quit()
                return
            elif cmd == "eval":
                expr = str(cmd_obj.get("expression", ""))
                try:
                    result = eval(expr, frame.f_globals, frame.f_locals)
                    emit({"type": "eval_result", "expression": expr, "result": repr(result)})
                except Exception as e:
                    emit({"type": "eval_result", "expression": expr, "error": f"{type(e).__name__}: {e}"})

    def user_line(self, frame):
        if self._should_pause_here(frame):
            self._wait_for_command(frame)

    def user_exception(self, frame, exc_info):
        exc_type, exc_val, _ = exc_info
        emit({
            "type": "exception",
            "text": f"{exc_type.__name__}: {exc_val}",
            "file": os.path.relpath(os.path.abspath(frame.f_code.co_filename), self.target_dir)
            if os.path.abspath(frame.f_code.co_filename).startswith(self.target_dir)
            else os.path.basename(frame.f_code.co_filename),
            "line": frame.f_lineno,
        })


def read_commands():
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            cmd = msg.get("cmd")
            if cmd == "set_breakpoints" and debugger_ref is not None:
                debugger_ref.apply_breakpoints(msg.get("breakpoints", {}))
                continue
            command_queue.put(msg)
            if cmd == "stop":
                return
    finally:
        # Ensure debugger terminates cleanly if parent closes stdin
        command_queue.put({"cmd": "stop"})


def main():
    global debugger_ref
    if len(sys.argv) < 3:
        emit({"type": "error", "error": "Usage: debugger_bridge.py <project_dir> <entry_file> [breakpoints_json]"})
        sys.exit(1)

    target_dir = os.path.abspath(sys.argv[1])
    entry_file = os.path.abspath(sys.argv[2])
    breakpoints = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}

    if not entry_file.startswith(target_dir + os.sep):
        emit({"type": "error", "error": "Entry file escapes project directory."})
        sys.exit(1)

    sys.path.insert(0, os.path.dirname(entry_file))
    os.chdir(target_dir)

    debugger_ref = UADEDebugger(target_dir, entry_file, breakpoints)
    reader = threading.Thread(target=read_commands, daemon=True)
    reader.start()

    emit({"type": "ready"})

    sys.stdout = StreamRedirect("stdout")
    sys.stderr = StreamRedirect("stderr")

    exit_code = 0
    try:
        with open(entry_file, "r", encoding="utf-8") as f:
            source = f.read()
        code = compile(source, entry_file, "exec")
        glb = {"__name__": "__main__", "__file__": entry_file}
        debugger_ref.run(code, glb, glb)
    except bdb.BdbQuit:
        pass
    except SystemExit as e:
        exit_code = int(e.code) if isinstance(e.code, int) else 0
    except Exception:
        exit_code = 1
        emit({"type": "stderr", "text": traceback.format_exc()})
    finally:
        sys.stdout = real_stdout
        sys.stderr = real_stderr
        emit({"type": "exited", "exitCode": exit_code})


if __name__ == "__main__":
    main()
