"""Reference runner with optional persistent sessions. Deploy only in a dedicated sandbox."""
import hmac
import json
import os
import signal
import subprocess
import tempfile
import threading
import secrets
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from sessions import SessionStore, runner_env, bash_args, TIMEOUT

SESSIONS = SessionStore()

TOKEN = os.environ.get("MENTOR_TOKEN", "")
TARGETS = {"bash": ("Bash (isolated invocation)", ["bash", "--noprofile", "--norc", "-c"]),
           "python": ("Python (isolated invocation)", ["python3", "-I", "-c"])}
LOCK = threading.Lock()
JOBS = {}
CANCELS = {}
JOBS_LOCK = threading.Lock()
MAX_JOBS = 128
MAX_RUNNING = 8

def run_job(job_id, target, data):
    cancel = CANCELS[job_id]
    def progress(output, truncated):
        with JOBS_LOCK:
            JOBS[job_id].update(output=output, truncated=truncated)
    try:
        if 'session_id' in data:
            result = SESSIONS.run(target, data['session_id'], data['code'], progress, cancel, data.get('timeout_seconds'))
        elif LOCK.acquire(False):
            try:
                result = execute(target, data['code'], progress, cancel, data.get('timeout_seconds'))
            finally:
                LOCK.release()
        else:
            raise RuntimeError('Runner busy')
    except Exception as exc:
        result = {'status': 'error', 'output': str(exc) if isinstance(exc, (RuntimeError, ValueError)) else 'Execution failed', 'exit_code': None}
    with JOBS_LOCK:
        JOBS[job_id].update(result, finished_at=time.time())
        CANCELS.pop(job_id, None)

def start_job(target, data):
    with JOBS_LOCK:
        for key, job in list(JOBS.items()):
            if job.get('finished_at', float('inf')) < time.time() - 1800:
                del JOBS[key]
        if len(JOBS) >= MAX_JOBS or sum(j['status'] == 'running' for j in JOBS.values()) >= MAX_RUNNING:
            raise RuntimeError('Execution limit reached')
        job_id = secrets.token_hex(32)
        JOBS[job_id] = {'execution_id': job_id, 'status': 'running', 'output': '', 'repl_id': target, 'session_id': data.get('session_id'), 'started_at': time.time(), 'timeout_seconds': data.get('timeout_seconds', TIMEOUT)}
        CANCELS[job_id] = threading.Event()
        snapshot = dict(JOBS[job_id])
    threading.Thread(target=run_job, args=(job_id, target, data), daemon=True).start()
    return snapshot

def execute(target, code, progress=None, cancel=None, timeout_seconds=None):
    with tempfile.TemporaryFile() as output:
        args = bash_args() + ["-c"] if target == "bash" else TARGETS[target][1]
        proc = subprocess.Popen(args + [code], stdout=output,
                                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                start_new_session=True, env=runner_env(),
                                cwd=os.environ.get("MENTOR_WORKDIR", "/tmp"))
        status = "ok"
        try:
            deadline = time.monotonic() + (TIMEOUT if timeout_seconds is None else timeout_seconds)
            while proc.poll() is None:
                if progress:
                    data = os.pread(output.fileno(), 65537, 0)
                    progress(data[:65536].decode("utf-8", "replace"), len(data) > 65536)
                if cancel is not None and cancel.is_set():
                    status = "cancelled"
                    try:
                        os.killpg(proc.pid, signal.SIGINT)
                        proc.wait(timeout=0.5)
                    except (ProcessLookupError, subprocess.TimeoutExpired):
                        pass
                    break
                if time.monotonic() >= deadline:
                    status = "timeout"
                    break
                time.sleep(0.05)
            if status == "ok" and proc.returncode:
                status = "error"
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        output.seek(0)
        data = output.read(65537)
        return {"status": status, "output": data[:65536].decode("utf-8", "replace"),
                "truncated": len(data) > 65536, "exit_code": proc.returncode}

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode(), ("Bearer " + TOKEN).encode()):
            self.send_json(401, {"error": "Unauthorized"})
            return False
        return True

    def do_GET(self):
        if not self.authorized(): return
        if self.path.startswith("/v1/sessions/"):
            try:
                return self.send_json(200, SESSIONS.metadata(self.path.removeprefix("/v1/sessions/")))
            except ValueError:
                return self.send_json(400, {"error": "Invalid session"})
        if self.path == "/v1/executions":
            with JOBS_LOCK:
                jobs = [{k: v for k, v in j.items() if k != "output"} for j in JOBS.values()]
            return self.send_json(200, {"executions": jobs})
        if self.path.startswith("/v1/executions/"):
            with JOBS_LOCK:
                job = JOBS.get(self.path.rsplit("/", 1)[-1])
                snapshot = dict(job) if job else None
            return self.send_json(200, snapshot) if snapshot else self.send_json(404, {"error": "Not found"})
        if self.path != "/v1/repls":
            return self.send_json(404, {"error": "Not found"})
        self.send_json(200, {"repls": [{"id": key, "name": key.capitalize(), "persistent": True, "async_execution": True, "default_timeout_seconds": TIMEOUT, "max_timeout_seconds": 1800} for key, value in TARGETS.items()]})

    def do_POST(self):
        if not self.authorized(): return
        if self.path.startswith("/v1/executions/") and self.path.endswith("/cancel"):
            parts = self.path.split("/")
            if len(parts) != 5:
                return self.send_json(404, {"error": "Not found"})
            with JOBS_LOCK:
                job = JOBS.get(parts[3])
                if job is not None:
                    event = CANCELS.get(parts[3])
                    if event is not None:
                        event.set()
                    snapshot = dict(job)
            return self.send_json(202, snapshot) if job is not None else self.send_json(404, {"error": "Not found"})
        if self.path not in ("/v1/execute", "/v1/executions", "/v1/sessions/reset"):
            return self.send_json(404, {"error": "Not found"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 400000: raise ValueError()
            data = json.loads(self.rfile.read(size))
            if self.path == "/v1/sessions/reset":
                SESSIONS.reset(data["session_id"])
                return self.send_json(200, {"status": "ok"})
            target, code = data["repl_id"], data["code"]
            timeout = data.get("timeout_seconds", TIMEOUT)
            if type(timeout) is not int or not 1 <= timeout <= 1800:
                raise ValueError()
            if target not in TARGETS or not isinstance(code, str) or not code.strip() or len(code) > 65536 or "\x00" in code:
                raise ValueError()
        except RuntimeError as exc:
            return self.send_json(409, {"error": str(exc)})
        except (ValueError, KeyError, TypeError):
            return self.send_json(400, {"error": "Invalid request"})
        if self.path == "/v1/executions":
            from sessions import SESSION_ID
            if "session_id" in data and (not isinstance(data["session_id"], str) or not SESSION_ID.fullmatch(data["session_id"])):
                return self.send_json(400, {"error": "Invalid session"})
            try:
                return self.send_json(202, start_job(target, data))
            except RuntimeError as exc:
                return self.send_json(409, {"error": str(exc)})
        if "session_id" in data:
            try:
                result = SESSIONS.run(target, data["session_id"], code, timeout_seconds=timeout)
            except ValueError:
                return self.send_json(400, {"error": "Invalid session"})
            except RuntimeError as exc:
                return self.send_json(409, {"error": str(exc)})
            except OSError:
                return self.send_json(500, {"error": "Session execution failed"})
            return self.send_json(200, result)
        if not LOCK.acquire(blocking=False):
            return self.send_json(409, {"error": "Runner busy"})
        try:
            result = execute(target, code, timeout_seconds=timeout)
        except OSError:
            return self.send_json(500, {"error": "Execution failed"})
        finally:
            LOCK.release()
        self.send_json(200, result)

if __name__ == "__main__":
    if len(TOKEN) < 32:
        raise SystemExit("Set MENTOR_TOKEN to a random secret of at least 32 characters")
    if os.getuid() == 0:
        raise SystemExit("Do not run Mentor as root")
    threading.Thread(target=SESSIONS.maintain, daemon=True).start()
    ThreadingHTTPServer((os.environ.get("MENTOR_BIND", "127.0.0.1"), int(os.environ.get("MENTOR_PORT", "8080"))), Handler).serve_forever()

