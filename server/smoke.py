"""Exercise the published HTTP API against a disposable runner."""
import json
import os
import secrets
import time
import urllib.error
import urllib.request

BASE = os.environ["MENTOR_TEST_URL"]
TOKEN = os.environ["MENTOR_TEST_TOKEN"]

def request(path, payload=None, token=TOKEN):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(BASE + path, data=data, headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as exc:
        return exc.code, json.load(exc)

def main():
    for attempt in range(30):
        try:
            status, targets = request("/v1/repls")
            if status == 200:
                break
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(1)
    else:
        raise AssertionError("Server did not become ready")
    assert {r["id"] for r in targets["repls"] if r["persistent"]} >= {"bash", "python"}
    assert request("/v1/repls", token="invalid")[0] == 401
    assert request("/v1/execute", {"repl_id":"bad","code":"true"})[0] == 400
    for target, init, follow, expected in [
        ("python", "x=42", "x+1", "43\n"),
        ("bash", "x=42; cd /", 'printf "%s:%s" "$x" "$PWD"', "42:/"),
    ]:
        key = secrets.token_hex(32)
        try:
            def run(code):
                status, result = request("/v1/execute", {"repl_id":target,"session_id":key,"code":code})
                assert status == 200, (status, result)
                return result
            assert run(init)["session_created"]
            result = run(follow)
            assert result["status"] == "ok" and result["output"] == expected, result
            assert not result["session_created"]
            assert request("/v1/sessions/reset", {"session_id":key})[0] == 200
            assert run(init)["session_created"]
        finally:
            request("/v1/sessions/reset", {"session_id":key})
    status, result = request("/v1/execute", {"repl_id":"python","code":"print(2+2)"})
    assert status == 200 and result["output"] == "4\n", result
    print("HTTP smoke checks passed")

if __name__ == "__main__":
    main()
