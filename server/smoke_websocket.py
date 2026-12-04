"""Dependency-free integration test for the Rust execution WebSocket."""
import base64
import hashlib
import json
import os
import socket
import struct
import urllib.request
from urllib.parse import urlsplit

URL = os.environ["MENTOR_TEST_URL"]
TOKEN = os.environ["MENTOR_TEST_TOKEN"]

def api(path, payload=None):
    request = urllib.request.Request(URL + path,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)

def connect(execution_id=None, token=TOKEN):
    url = urlsplit(URL)
    sock = socket.create_connection((url.hostname, url.port), timeout=10)
    stream = sock.makefile("rb")
    key = base64.b64encode(os.urandom(16)).decode()
    sock.sendall((f"GET /ws/v1 HTTP/1.1\r\nHost: {url.netloc}\r\n"
                  f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    assert b" 101 " in stream.readline()
    headers = {}
    while True:
        line = stream.readline()
        if line == b"\r\n":
            break
        assert line
        k, v = line.decode().split(":", 1)
        headers[k.lower()] = v.strip()
    assert headers["sec-websocket-accept"] == base64.b64encode(
        hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    message = {"token": token}
    if execution_id is not None:
        message["execution_id"] = execution_id
    send(sock, message)
    return sock, stream

def send(sock, message):
    data = json.dumps(message).encode()
    mask = os.urandom(4)
    size = bytes([128 | len(data)]) if len(data) < 126 else bytes([254]) + struct.pack("!H", len(data))
    sock.sendall(b"\x81" + size + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def receive_message(stream):
    header = stream.read(2)
    if not header:
        return None
    assert len(header) == 2
    opcode = header[0] & 15
    size = header[1] & 127
    assert not header[1] & 128
    if size == 126:
        size = struct.unpack("!H", stream.read(2))[0]
    elif size == 127:
        size = struct.unpack("!Q", stream.read(8))[0]
    assert size <= 1048576
    payload = stream.read(size)
    if opcode == 8:
        return None
    assert opcode == 1 and header[0] & 128
    return json.loads(payload)

def receive(stream):
    message = receive_message(stream)
    return None if message is None else message["execution"]

def main():
    job = api("/v1/executions", {"repl_id": "bash", "code": "echo first; sleep 2; echo second"})
    execution_id = job["execution_id"]
    sock, stream = connect(execution_id, "invalid")
    with sock, stream:
        assert receive(stream) is None, "unauthenticated client received execution data"
    sock, stream = connect(execution_id)
    with sock, stream:
        # Disconnect during execution, then recover from the same authoritative state.
        while True:
            snapshot = receive(stream)
            assert snapshot and snapshot["execution_id"] == execution_id
            if "first" in snapshot["output"] or snapshot["status"] != "running":
                break
    sock, stream = connect(execution_id)
    with sock, stream:
        while True:
            snapshot = receive(stream)
            assert snapshot and snapshot["execution_id"] == execution_id
            if snapshot["status"] != "running":
                break
    assert snapshot["status"] == "ok"
    assert snapshot["output"] == "first\nsecond\n"
    assert api("/v1/executions/" + execution_id) == snapshot
    sock, stream = connect(execution_id)
    with sock, stream:
        assert receive(stream) == snapshot
    # A single authenticated connection can follow multiple jobs and remain
    # open after terminal snapshots. Use separate persistent sessions.
    jobs = [api("/v1/executions", {"repl_id": "bash", "code": "sleep 1; echo multiplex",
            "session_id": os.urandom(32).hex()}) for _ in range(2)]
    ids = {j["execution_id"] for j in jobs}
    sock, stream = connect()
    with sock, stream:
        assert receive_message(stream) == {"type": "ready"}
        for job_id in ids:
            send(sock, {"type": "subscribe", "execution_id": job_id})
        finished = set()
        while finished != ids:
            snapshot = receive(stream)
            assert snapshot["execution_id"] in ids
            if snapshot["status"] != "running":
                assert snapshot["status"] == "ok"
                assert snapshot["output"] == "multiplex\n"
                finished.add(snapshot["execution_id"])
        send(sock, {"type": "ping"})
        assert receive_message(stream) == {"type": "pong"}
        send(sock, {"type": "subscribe", "execution_id": execution_id})
        assert receive(stream) == api("/v1/executions/" + execution_id)
    sock, stream = connect()
    with sock, stream:
        assert receive_message(stream) == {"type": "ready"}
        send(sock, {"type": "subscribe_events"})
        assert receive_message(stream)["type"] == "state.invalidated"
        session_id = os.urandom(32).hex()
        job = api("/v1/executions", {"repl_id": "bash", "session_id": session_id,
                  "code": "echo event; sleep 0.5; echo done"})
        execution_id = job["execution_id"]
        seen = set()
        while "execution.completed" not in seen:
            event = receive_message(stream)
            assert event
            if event.get("session_id") != session_id:
                continue
            assert "code" not in event and "output" not in event
            seen.add(event["type"])
        assert {"execution.started", "execution.output", "execution.completed",
                "session.created", "session.updated"} <= seen
        assert api("/v1/executions/" + execution_id)["output"] == "event\ndone\n"
        api("/v1/sessions/reset", {"session_id": session_id})
        while True:
            event = receive_message(stream)
            if event["type"] == "session.closed" and event["session_id"] == session_id:
                break
        send(sock, {"type": "unsubscribe_events"})
        send(sock, {"type": "ping"})
        assert receive_message(stream) == {"type": "pong"}
    print("WebSocket authentication, reconnect, multiplexing, events and HTTP recovery passed")

if __name__ == "__main__":
    main()
