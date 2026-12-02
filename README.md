# Mentor

Manifest V3 extension for ChatGPT code blocks and user-selected remote execution targets.

## Install

1. Open chrome://extensions, enable Developer mode, then Load unpacked and choose the extension directory.
2. Start a trusted compatible server. Open Mentor's popup, add its base URL, name and token, and grant its host permission.
3. Select a discovered target. Reload ChatGPT. Click ▶ above a code block and review or edit the code in Mentor’s modal and explicitly approve the displayed destination. Ctrl/Cmd+Enter executes; Escape cancels.
4. Execution records (actual approved code, combined output, status, exit code when available and client duration) appear below the block and are appended to the composer by default as Markdown with separate dynamically sized fences. The per-run checkbox overrides the default. Records below blocks are page-local and disappear on reload; no durable history is stored yet. Disable automatic insertion in the popup if desired. Mentor never sends the composer automatically.

## Reference server (Linux)

The bundled server supports persistent Bash and Python processes. Python variables/imports and Bash variables/functions/cwd survive successive executions. Sessions are in memory, not durable across server restarts. Interactive stdin, terminal applications and background jobs are not supported. There is no SSH dependency.

Run only in a dedicated disposable sandbox; arbitrary code execution is the purpose of this service. Do not expose it to the public internet or mount host directories, credentials, or Docker sockets. Prefer TLS even inside a VPN. Example local deployment:

    docker build -t mentor-runner server
    export MENTOR_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
    docker run --rm --name mentor --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1 -e MENTOR_TOKEN -p 127.0.0.1:8080:8080 mentor-runner

For remote access bind the published port to a trusted VPN address or use a TLS reverse proxy. Restrict inbound traffic to authorized clients and block unwanted container egress. The token grants arbitrary execution inside the runner. Treat it as a secret. Container isolation is not a hardened multi-tenant security boundary. Output is capped on return; the tmpfs limits temporary file growth. The runner limits persistent sessions to eight, expires idle sessions after 30 minutes, serializes commands within a session (busy requests return 409), and times out after 300 seconds by default (set MENTOR_TIMEOUT_SECONDS to 1–1800). Timeout or interpreter termination destroys the session. Sessions are logical state separation, not security isolation; all code shares the container and filesystem.

The runner inherits the server environment except MENTOR_TOKEN by default. Set MENTOR_INHERIT_ENV=0 for the old minimal environment. Other environment secrets may be accessible to executed code; launch the server from a correctly configured shell.

## Protocol v1

All endpoints require Authorization: Bearer TOKEN. No cookies, private ChatGPT APIs, or ChatGPT credentials are used. HTTPS is recommended. The extension makes requests from its service worker; configured tokens are stored locally and inaccessible to content scripts.

GET /v1/repls returns:
    {"repls":[{"id":"python","name":"Python","persistent":true}]}

POST /v1/execute accepts JSON:
    {"repl_id":"python","code":"print(2 + 2)"}

Response HTTP 200:
    {"status":"ok","output":"4\n","truncated":false,"exit_code":0}

Status is ok, error or timeout. HTTP errors represent transport/request failures. Return combined output as plain text, not HTML. Omit session_id for legacy stateless execution. For persistent targets, send a 64-character lowercase hexadecimal session_id in POST /v1/execute. The server creates the session on first use; session_created and session_lost flags report lifecycle changes. POST /v1/sessions/reset with {"session_id":"..."} destroys that session, returning {"status":"ok"}. Reset is idempotent. The extension derives an opaque session ID from a local random salt, server, target and conversation ID (tab ID fallback for unsaved chats). Existing servers without persistent:true remain stateless; remove/re-add to refresh capabilities. The popup toggles persistent mode and the reset icon resets the active conversation session. Unsaved chats transitioning to a saved ID start a new session. Respond within the configured server timeout (the updated client has a 1810-second request budget); the client does not retry execution automatically. Multiple servers and targets are supported; selection is global to the extension. Remove and re-add a server to refresh discovery.

## Verification

    python3 -m unittest discover -s server -p 'test_*.py'
    node --check extension/background.js
    node --check extension/content.js
    node --check extension/popup.js
    node --test tests/*.test.js

GitHub Actions runs the Python tests, JavaScript syntax and manifest checks, all Node regression tests, and a restricted Docker smoke test on pull requests and pushes to main. The background tests use mocked Chrome storage and HTTP, not a live server.

Manual Chrome checks: dynamic code blocks, duplicate prevention, server selection, permission denial, expired token, timeout, existing composer text, navigation during execution, and disabled auto-insertion. Also verify the modal editor, Restore original, Escape, Ctrl/Cmd+Enter, per-run auto-insert, and reopening after navigation or DOM removal. ChatGPT DOM is not a stable public API; selectors and composer insertion require browser testing. No streaming, cancellation, durable storage or per-conversation target selection in this version. Test reset, state retention, session isolation, and timeouts before deploying.

