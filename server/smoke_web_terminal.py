"""End-to-end checks for the Rust runner's shared web console API."""
import secrets
import time
import urllib.request
from smoke import BASE, request

def wait(job_id):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        status, job = request("/v1/executions/" + job_id)
        assert status == 200, (status, job)
        if job["status"] != "running":
            return job
        time.sleep(0.1)
    raise AssertionError("Execution did not finish")

def main():
    with urllib.request.urlopen(BASE + "/terminal", timeout=5) as response:
        assert response.status == 200
        assert "frame-ancestors 'none'" in response.headers["Content-Security-Policy"]
        assert b"Mentor Terminal" in response.read()
    with urllib.request.urlopen(BASE + "/terminal.js", timeout=5) as response:
        assert response.status == 200
        assert "javascript" in response.headers["Content-Type"]
    session = secrets.token_hex(32)
    path = "/v1/sessions/" + session
    assert request(path, token="invalid")[0] == 401
    assert request(path)[1]["status"] == "not_started"
    assert request("/v1/executions", token="invalid")[0] == 401
    def launch(code):
        status, job = request("/v1/executions", {
            "repl_id": "bash", "session_id": session,
            "code": code, "timeout_seconds": 10})
        assert status == 202, (status, job)
        return wait(job["execution_id"])
    try:
        # Both clients use the same public API and session ID.
        first = launch("mentor_web_test=42; cd /")
        assert first["status"] == "ok" and first["session_created"]
        status, meta = request(path)
        assert status == 200 and meta["status"] == "idle" and meta["cwd"] == "/", meta
        assert meta["pid"] > 0
        second = launch('printf "%s:%s" "$mentor_web_test" "$PWD"')
        assert second["status"] == "ok" and second["output"] == "42:/", second
        assert not second["session_created"]
        assert request(path)[1]["pid"] == meta["pid"]
        status, listing = request("/v1/executions")
        assert status == 200
        jobs = [j for j in listing["executions"] if j["session_id"] == session]
        assert len(jobs) == 2
        assert all("output" not in j and "code" not in j for j in jobs)
        assert first["code"] == "mentor_web_test=42; cd /"
        assert request("/v1/executions/" + first["execution_id"], token="invalid")[0] == 401
    finally:
        assert request("/v1/sessions/reset", {"session_id": session})[0] == 200
    assert request(path)[1]["status"] == "not_started"
    print("Web terminal HTTP checks passed")

if __name__ == "__main__":
    main()
