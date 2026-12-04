"""Bounded, in-memory interpreter sessions for a trusted single-user runner."""
import base64
import os
import re
import secrets
import selectors
import signal
import subprocess
import threading
import time

MAX_SESSIONS = 8
IDLE_SECONDS = 1800
TIMEOUT = int(os.environ.get("MENTOR_TIMEOUT_SECONDS", "300"))
if not 1 <= TIMEOUT <= 1800:
    raise ValueError("MENTOR_TIMEOUT_SECONDS must be between 1 and 1800")

def bash_args():
    return ["bash", "--login"] if os.environ.get("MENTOR_LOGIN_SHELL", "0") == "1" else ["bash", "--noprofile", "--norc"]


def runner_env():
    if os.environ.get("MENTOR_INHERIT_ENV", "1") == "0":
        return {"PATH": "/usr/local/bin:" + os.defpath, "LANG": "C.UTF-8"}
    return {k: v for k, v in os.environ.items() if k != "MENTOR_TOKEN"}
LIMIT = 65536
SESSION_ID = re.compile(r"[a-f0-9]{64}")

PYTHON_WORKER = r"""
import ast, base64, sys, traceback
scope = {"__name__": "__main__"}
for line in sys.stdin:
    marker, encoded = line.strip().split(" ", 1)
    status = 0
    try:
        source = base64.b64decode(encoded).decode()
        tree = ast.parse(source, mode="exec")
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            tail = tree.body.pop()
            exec(compile(tree, "<mentor>", "exec"), scope)
            value = eval(compile(ast.Expression(tail.value), "<mentor>", "eval"), scope)
            if value is not None:
                print(repr(value))
        else:
            exec(compile(tree, "<mentor>", "exec"), scope)
    except BaseException:
        traceback.print_exc()
        status = 1
    sys.stdout.flush()
    sys.stderr.flush()
    print("\n" + marker + ":" + str(status), flush=True)
"""

class Session:
    def __init__(self, target):
        self.target = target
        self.last_used = time.monotonic()
        self.lock = threading.Lock()
        args = (["python3", "-I", "-u", "-c", PYTHON_WORKER] if target == "python"
                else bash_args())
        self.proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, start_new_session=True,
                                     env=runner_env(),
                                     cwd=os.environ.get("MENTOR_WORKDIR", "/tmp"), bufsize=0)

    def close(self):
        try:
            os.killpg(self.proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()

    def run(self, code, progress=None, cancel=None, timeout_seconds=None):
        marker = "MENTOR_" + secrets.token_hex(24)
        encoded = base64.b64encode(code.encode()).decode()
        if self.target == "python":
            command = marker + " " + encoded + "\n"
        else:
            # Decode into a variable and eval in the current shell, not a subshell.
            command = ("__mentor_source=$(printf %s '" + encoded + "' | base64 -d; printf .); "
                       "eval \"${__mentor_source%.}\"; "
                       "printf '\\n" + marker + ":%s\\n' \"$?\"\n")
        payload = memoryview(command.encode())
        pattern = re.compile(rb"\n" + marker.encode() + rb":([0-9]+)\n")
        output = bytearray()
        pending = b""
        truncated = False
        deadline = time.monotonic() + (TIMEOUT if timeout_seconds is None else timeout_seconds)
        def append(data):
            nonlocal truncated
            remaining = LIMIT - len(output)
            output.extend(data[:remaining])
            truncated |= len(data) > remaining
        interrupted = False
        with selectors.DefaultSelector() as selector:
            os.set_blocking(self.proc.stdin.fileno(), False)
            selector.register(self.proc.stdin, selectors.EVENT_WRITE)
            selector.register(self.proc.stdout, selectors.EVENT_READ)
            while time.monotonic() < deadline:
                if cancel is not None and cancel.is_set() and not interrupted:
                    interrupted = True
                    deadline = min(deadline, time.monotonic() + 0.5)
                    try:
                        os.killpg(self.proc.pid, signal.SIGINT)
                    except ProcessLookupError:
                        pass
                for key, _ in selector.select(min(0.1, max(0, deadline - time.monotonic()))):
                    if key.fileobj is self.proc.stdin:
                        try:
                            payload = payload[os.write(key.fd, payload):]
                        except (BrokenPipeError, BlockingIOError):
                            if self.proc.poll() is not None:
                                return self.result(output, truncated, "cancelled" if interrupted else "error", None, True)
                            continue
                        if not payload:
                            selector.unregister(key.fileobj)
                        continue
                    chunk = os.read(key.fd, 8192)
                    if not chunk:
                        append(pending)
                        return self.result(output, truncated, "cancelled" if interrupted else "error", self.proc.poll(), True)
                    pending += chunk
                    match = pattern.search(pending)
                    if match:
                        append(pending[:match.start()])
                        status = int(match.group(1))
                        return self.result(output, truncated, "cancelled" if interrupted else ("ok" if status == 0 else "error"), status, interrupted)
                    # Retain only a possible partial protocol marker, not arbitrary output.
                    prefix = b"\n" + marker.encode() + b":"
                    pos = pending.find(prefix)
                    if pos < 0:
                        keep = next((n for n in range(min(len(prefix)-1, len(pending)), 0, -1) if pending.endswith(prefix[:n])), 0)
                        pos = len(pending) - keep
                    if pos:
                        append(pending[:pos])
                        pending = pending[pos:]
                    if progress:
                        progress(output.decode("utf-8", "replace"), truncated)
        append(pending)
        return self.result(output, truncated, "cancelled" if interrupted else "timeout", None, True)

    @staticmethod
    def result(output, truncated, status, exit_code, lost):
        return {"output": output.decode("utf-8", "replace"), "truncated": truncated,
                "status": status, "exit_code": exit_code, "session_lost": lost}

class SessionStore:
    def __init__(self):
        self.items = {}
        self.lock = threading.Lock()

    def reap(self):
        with self.lock:
            for key, session in list(self.items.items()):
                if time.monotonic() - session.last_used > IDLE_SECONDS and session.lock.acquire(False):
                    try:
                        self.items.pop(key)
                        session.close()
                    finally:
                        session.lock.release()

    def run(self, target, key, code, progress=None, cancel=None, timeout_seconds=None):
        if not isinstance(key, str) or not SESSION_ID.fullmatch(key):
            raise ValueError("Invalid session ID")
        self.reap()
        with self.lock:
            session = self.items.get(key)
            created = session is None
            if created:
                if len(self.items) >= MAX_SESSIONS:
                    raise RuntimeError("Session limit reached; reset an unused session")
                session = self.items[key] = Session(target)
            if session.target != target:
                raise ValueError("Session target mismatch")
            if not session.lock.acquire(False):
                raise RuntimeError("Session busy")
        try:
            result = session.run(code, progress, cancel, timeout_seconds)
            result["session_created"] = created
            if result["session_lost"]:
                with self.lock:
                    self.items.pop(key, None)
                session.close()
            return result
        except BaseException:
            with self.lock:
                self.items.pop(key, None)
            session.close()
            raise
        finally:
            session.last_used = time.monotonic()
            session.lock.release()

    def metadata(self, key):
        if not isinstance(key, str) or not SESSION_ID.fullmatch(key):
            raise ValueError("Invalid session ID")
        with self.lock:
            session = self.items.get(key)
            if session is None or session.proc.poll() is not None:
                return {"status": "not_started", "pid": None, "cwd": None}
            pid = session.proc.pid
            cwd = None
            try:
                if os.path.isdir("/proc"):
                    cwd = os.readlink(f"/proc/{pid}/cwd")
                elif os.path.isfile("/usr/sbin/lsof"):
                    info = subprocess.run(["/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn0"], capture_output=True, timeout=2, check=False)
                    for field in info.stdout.split(b"\0"):
                        if field.startswith(b"n/"):
                            cwd = os.fsdecode(field[1:])
                            break
            except (OSError, subprocess.TimeoutExpired):
                pass
            return {"status": "running" if session.lock.locked() else "idle", "pid": pid, "cwd": cwd, "repl_id": session.target}

    def reset(self, key):
        if not isinstance(key, str) or not SESSION_ID.fullmatch(key):
            raise ValueError("Invalid session ID")
        with self.lock:
            session = self.items.get(key)
            if not session:
                return
            if not session.lock.acquire(False):
                raise RuntimeError("Session busy")
            try:
                self.items.pop(key)
                session.close()
            finally:
                session.lock.release()

    def maintain(self):
        while True:
            time.sleep(30)
            self.reap()
