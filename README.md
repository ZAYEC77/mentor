# Mentor

Manifest V3 extension for ChatGPT code blocks and user-selected remote execution targets.

## Install

1. Open chrome://extensions, enable Developer mode, then Load unpacked and choose the extension directory.
2. Start a trusted compatible server. Open Mentor's popup, add its base URL, name and token, and grant its host permission.
3. Select a discovered target. Reload ChatGPT. Click ▶ above a code block and confirm the displayed code and destination.
4. Output appears below the block and is appended to the composer by default. Disable automatic insertion in the popup if desired. Mentor never sends the composer automatically.

## Reference server (Linux)

The bundled server is a **stateless runner**, not a persistent interactive terminal. Bash and Python execute independently per request. Persistent REPL implementations can implement the same protocol. There is no SSH dependency.

Run only in a dedicated disposable sandbox; arbitrary code execution is the purpose of this service. Do not expose it to the public internet or mount host directories, credentials, or Docker sockets. Prefer TLS even inside a VPN. Example local deployment:

    docker build -t mentor-runner server
    export MENTOR_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
    docker run --rm --name mentor --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1 -e MENTOR_TOKEN -p 127.0.0.1:8080:8080 mentor-runner

For remote access bind the published port to a trusted VPN address or use a TLS reverse proxy. Restrict inbound traffic to authorized clients and block unwanted container egress. The token grants arbitrary execution inside the runner. Treat it as a secret. Container isolation is not a hardened multi-tenant security boundary. Output is capped on return; the tmpfs limits temporary file growth. The runner serializes jobs and times out after 15 seconds.

## Protocol v1

Both endpoints require Authorization: Bearer TOKEN. No cookies, private ChatGPT APIs, or ChatGPT credentials are used. HTTPS is recommended. The extension makes requests from its service worker; configured tokens are stored locally and inaccessible to content scripts.

GET /v1/repls returns:
    {"repls":[{"id":"python","name":"Python"}]}

POST /v1/execute accepts JSON:
    {"repl_id":"python","code":"print(2 + 2)"}

Response HTTP 200:
    {"status":"ok","output":"4\n","truncated":false,"exit_code":0}

Status is ok, error or timeout. HTTP errors represent transport/request failures. Return combined output as plain text, not HTML. Implementations may maintain REPL state per target; the client does not assume an interpreter type. Respond within 25 seconds; the client does not retry execution automatically. Multiple servers and targets are supported; selection is global to the extension. Remove and re-add a server to refresh discovery.

## Verification

    python3 -m unittest discover -s server -p 'test_*.py'
    node --check extension/background.js
    node --check extension/content.js
    node --check extension/popup.js

Manual Chrome checks: dynamic code blocks, duplicate prevention, server selection, permission denial, expired token, timeout, existing composer text, navigation during execution, and disabled auto-insertion. ChatGPT DOM is not a stable public API; selectors and composer insertion require browser testing. No persistent REPL, streaming, cancellation, or per-conversation target selection in this first version.

