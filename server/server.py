"""Reference non-persistent runner. Deploy only in a dedicated sandbox."""
import hmac
import json
import os
import signal
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("MENTOR_TOKEN", "")
TARGETS = {"bash": ("Bash (isolated invocation)", ["bash", "--noprofile", "--norc", "-c"]),
           "python": ("Python (isolated invocation)", ["python3", "-I", "-c"])}
LOCK = threading.Lock()

def execute(target, code):
    with tempfile.TemporaryFile() as output:
        proc = subprocess.Popen(TARGETS[target][1] + [code], stdout=output,
                                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                start_new_session=True, env={"PATH": os.defpath, "LANG": "C.UTF-8"},
                                cwd=os.environ.get("MENTOR_WORKDIR", "/tmp"))
        status = "ok"
        try:
            if proc.wait(timeout=15):
                status = "error"
        except subprocess.TimeoutExpired:
            status = "timeout"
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
        if self.path != "/v1/repls":
            return self.send_json(404, {"error": "Not found"})
        self.send_json(200, {"repls": [{"id": key, "name": value[0]} for key, value in TARGETS.items()]})

    def do_POST(self):
        if not self.authorized(): return
        if self.path != "/v1/execute":
            return self.send_json(404, {"error": "Not found"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 400000: raise ValueError()
            data = json.loads(self.rfile.read(size))
            target, code = data["repl_id"], data["code"]
            if target not in TARGETS or not isinstance(code, str) or not code.strip() or len(code) > 65536 or "\x00" in code:
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            return self.send_json(400, {"error": "Invalid request"})
        if not LOCK.acquire(blocking=False):
            return self.send_json(409, {"error": "Runner busy"})
        try:
            result = execute(target, code)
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
    ThreadingHTTPServer((os.environ.get("MENTOR_BIND", "127.0.0.1"), int(os.environ.get("MENTOR_PORT", "8080"))), Handler).serve_forever()

