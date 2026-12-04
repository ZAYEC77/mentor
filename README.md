# Mentor

Manifest V3 extension for ChatGPT code blocks and user-selected remote execution targets.

## Install

1. Open chrome://extensions, enable Developer mode, then Load unpacked and choose the extension directory.
2. Start a trusted compatible server. Open Mentor's popup, add its base URL, name and token, and grant its host permission.
3. Select a discovered target. Reload ChatGPT. Click ▶ above a code block and review or edit the code in Mentor’s modal and explicitly approve the displayed destination. Ctrl/Cmd+Enter executes; Escape closes the dialog.
4. Execution records (actual approved code, combined output, status, exit code when available and client duration) appear below the block and in the execution dialog. Closing a running dialog leaves the execution running; use Stop to cancel. Choose Insert code and output for a Markdown execution record with dynamically sized fences, Insert output for plain output, or Close to dismiss without insertion. Records below blocks are page-local and disappear on reload; no durable history is stored yet. Mentor never sends the composer automatically.

## Reference server (Linux)

The bundled server supports persistent Bash and Python processes. Python variables/imports and Bash variables/functions/cwd survive successive executions. Sessions are in memory, not durable across server restarts. Interactive stdin, terminal applications and background jobs are not supported. There is no SSH dependency.

Run only in a dedicated disposable sandbox; arbitrary code execution is the purpose of this service. Do not expose it to the public internet or mount host directories, credentials, or Docker sockets. Prefer TLS even inside a VPN. Example local deployment:

    docker build -t mentor-runner server
    export MENTOR_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
    docker run --rm --name mentor --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1 -e MENTOR_TOKEN -p 127.0.0.1:8080:8080 mentor-runner

For remote access bind the published port to a trusted VPN address or use a TLS reverse proxy. Restrict inbound traffic to authorized clients and block unwanted container egress. The token grants arbitrary execution inside the runner. Treat it as a secret. Container isolation is not a hardened multi-tenant security boundary. Output is capped on return; the tmpfs limits temporary file growth. The runner limits persistent sessions to eight, expires idle sessions after 30 minutes, serializes commands within a session (busy requests return 409), and times out after 300 seconds by default (set MENTOR_TIMEOUT_SECONDS to 1–1800). Timeout or interpreter termination destroys the session. Sessions are logical state separation, not security isolation; all code shares the container and filesystem.

The runner inherits the server environment except MENTOR_TOKEN by default. Set MENTOR_INHERIT_ENV=0 for the old minimal environment. Other environment secrets may be accessible to executed code; launch the server from a correctly configured shell. Set MENTOR_LOGIN_SHELL=1 to opt into Bash login startup files (/etc/profile and the first available user login profile). Default is off. Profiles may change PATH, cwd, or emit output; only use trusted profiles. Python is unaffected.

## Protocol v1

All endpoints require Authorization: Bearer TOKEN. No cookies, private ChatGPT APIs, or ChatGPT credentials are used. HTTPS is recommended. The extension makes requests from its service worker; configured tokens are stored locally and inaccessible to content scripts.

GET /v1/repls returns:
    {"repls":[{"id":"python","name":"Python","persistent":true}]}

POST /v1/execute accepts JSON:
    {"repl_id":"python","code":"print(2 + 2)"}

Response HTTP 200:
    {"status":"ok","output":"4\n","truncated":false,"exit_code":0}

Status is ok, error or timeout. HTTP errors represent transport/request failures. Return combined output as plain text, not HTML. Omit session_id for legacy stateless execution. For persistent targets, send a 64-character lowercase hexadecimal session_id in POST /v1/execute. The server creates the session on first use; session_created and session_lost flags report lifecycle changes. POST /v1/sessions/reset with {"session_id":"..."} destroys that session, returning {"status":"ok"}. Reset is idempotent. The extension derives an opaque session ID from a local random salt, server, target and conversation ID (tab ID fallback for unsaved chats). Existing servers without persistent:true remain stateless; remove/re-add to refresh capabilities. The popup toggles persistent mode and the reset icon resets the active conversation session. Unsaved chats transitioning to a saved ID start a new session. Legacy synchronous requests have a 25-second client budget; use the async API for longer commands; the client does not retry execution automatically. Multiple servers and targets are supported; selection is global to the extension. Remove and re-add a server to refresh discovery.

### Asynchronous execution (Python and Rust)

Discovery adds `async_execution: true`, `default_timeout_seconds` and `max_timeout_seconds` to each supported REPL. Re-add an existing server to refresh discovery. The default timeout is 300 seconds; supported per-run values are integer seconds from 1 through 1800.

| Method | Path | Response |
| --- | --- | --- |
| POST | /v1/executions | 202, execution snapshot |
| GET | /v1/executions | 200, object with executions array (metadata without output) |
| GET | /v1/executions/{id} | 200, execution snapshot |
| POST | /v1/executions/{id}/cancel | 202, execution snapshot; cancellation is asynchronous |

POST /v1/executions accepts the same repl_id, code and optional session_id as /v1/execute, plus optional timeout_seconds. Example:

    {"repl_id":"bash","code":"echo ready; sleep 30","timeout_seconds":60}

Snapshots contain execution_id (64 lowercase hex characters), repl_id, session_id (null for stateless), started_at (Unix seconds), timeout_seconds, status and output. While running, output is a bounded cumulative combined stdout/stderr snapshot, not a delta; replace the previous snapshot. Terminal statuses are ok, error, timeout and cancelled; terminal snapshots include finished_at and exit_code when available, plus truncated and session lifecycle flags when applicable.

Poll once per second until a terminal status. Cancellation requests SIGINT followed by forced cleanup if necessary; a cancelled persistent session is lost. Cancellation may race with natural completion; the terminal snapshot is authoritative. Do not retry a POST execution automatically after a network error. Unknown IDs return 404; invalid requests 400; capacity conflicts 409; authentication failures 401. A session busy error may be delivered as a terminal execution error after acceptance.

The server keeps at most 128 records and permits at most eight active asynchronous requests; completed records older than 30 minutes are purged on new submissions. Registry and sessions are in memory and disappear on restart. Polling, not SSE, is the supported live transport. Reconnecting clients must track the original server, session and execution ID; never submit the command again to recover an execution. The current inline UI does not yet reconnect automatically after reload.

## Verification

    python3 -m unittest discover -s server -p 'test_*.py'
    node --check extension/background.js
    node --check extension/content.js
    node --check extension/popup.js
    node --test tests/*.test.js

GitHub Actions runs the Python tests, JavaScript syntax and manifest checks, all Node regression tests, and a restricted Docker smoke test on pull requests and pushes to main. The background tests use mocked Chrome storage and HTTP, not a live server.

Manual Chrome checks: dynamic code blocks, duplicate prevention, server selection, permission denial, expired token, timeout, existing composer text, navigation during execution, and explicit result insertion. Also verify the modal editor, Restore original, Escape, Ctrl/Cmd+Enter, both result insertion modes, and reopening after navigation or DOM removal. ChatGPT DOM is not a stable public API; selectors and composer insertion require browser testing. Async output snapshots and cancellation are supported. SSE, durable storage and per-conversation target selection are not supported. Test reset, state retention, session isolation, and timeouts before deploying.


## Rust server latency diagnostics

Run `RUST_LOG=debug ./mentor-server --config config.toml` to enable detailed timing events on stderr. The default (`info`) reports execution summaries; `warn` reports summaries taking at least 1000 ms; `off` disables these diagnostics. `trace` currently has the same detail as `debug`. Only these simple level names are supported, not tracing filter directives.

For async executions, search for `request_id=<execution_id>` to correlate acceptance, task scheduling, session registry lock, interpreter startup, pipe write, first pipe read, completion marker, result publication and polling. Synchronous executions get a generated request ID. Durations use a monotonic clock; `ts_ms` is Unix wall-clock milliseconds for comparing events across requests. First pipe read can include the completion marker rather than user output; pipe write and read overlap. A read timeout is an internal 100 ms polling interval, not necessarily an execution failure. Session busy requests fail immediately rather than waiting for the session lock.

Compare `async_result_published` with the first subsequent `poll_response_ready status=terminal` timestamp to estimate client polling delay. Server timings do not include network transfer or browser rendering. The diagnostic events never include command text, output, authorization headers or tokens. Existing startup token display is unchanged; do not share raw startup logs without redacting it. No HTTP protocol or execution timeout changes are introduced.

## Hybrid HTTP / WebSocket transport (Rust)

HTTP remains the authoritative API for discovery, submission, cancellation, session metadata, execution lists and snapshots. Existing HTTP clients continue to work unchanged. REPL discovery advertises `websocket_execution: true`; refresh the server in the extension popup to enable it.

Connect to `/ws/v1` (use WSS for HTTPS deployments) and send a JSON authentication/subscription message within five seconds: `{"token":"<bearer token>","execution_id":"<execution id>"}`. Do not put the token in the URL. The server sends `{"type":"execution.snapshot","execution":{...}}` using the same execution snapshot as GET /v1/executions/:id, initially and when output changes or execution finishes. Snapshots are cumulative replacements, not deltas; intermediate snapshots may be coalesced. The legacy authentication/subscription form follows one execution and closes on terminal state. Multiplexed clients authenticate with `{"token":"<bearer token>"}`, receive `{"type":"ready"}`, and send `{"type":"subscribe","execution_id":"<id>"}` or `{"type":"unsubscribe","execution_id":"<id>"}`. Up to eight active subscriptions share a connection. Terminal snapshots remove their subscription but do not close the connection. Respond to `heartbeat` with `{"type":"ping"}`; the server responds with `pong` and closes inactive connections after 45 seconds. Maximum 32 concurrent sockets. No commands are submitted or retried by the socket. If disconnected, read the current state via HTTP or subscribe again to the original execution ID.

The extension shares a multiplexed connection per configured server between active execution waits and retains it for up to 30 seconds without pending waits. It falls back to HTTP polling on connection failure and re-subscribes on the next wait, never resubmitting a command. The legacy single-execution protocol remains available for existing clients. The web terminal uses push notifications to refresh HTTP snapshots and retains periodic reconciliation. Sidebar history and reload recovery still use HTTP. No durable storage or global session event stream is introduced by this change. Configure reverse proxies to permit WebSocket upgrades.

### Session event bus

Rust discovery advertises `session_events: true`. After authenticating a multiplexed socket and receiving `ready`, send `{"type":"subscribe_events"}` to receive metadata-only invalidations across the server, or `{"type":"unsubscribe_events"}` to stop them. Events include `session.created`, `session.updated`, `session.closed`, `execution.started`, `execution.output`, `execution.completed` and `state.invalidated`. Events carry session_id and execution_id when applicable. Session lifecycle events apply to persistent synchronous and asynchronous runs; execution lifecycle events apply to tracked asynchronous executions. No command text or output is included. Read the corresponding HTTP snapshot for current state. The initial subscription and receiver lag both produce state.invalidated; this is not a durable ordered event log.

The extension sidebar shares the background WebSocket, filters notifications to the current conversation session and refreshes via HTTP on changes. It retains a 10-second reconciliation interval when push is healthy and a 2-second fallback when unavailable. Refresh discovery to enable the capability. The web terminal also subscribes to global events; all existing HTTP operations remain supported.

### Active session inventory and web terminal

Authenticated `GET /v1/sessions` returns `{"sessions":[{"session_id":"...","repl_id":"bash","status":"idle","pid":123,"cwd":"/tmp"}]}`. It lists active persistent sessions independently of retained execution history, including sessions created through synchronous HTTP execution. Running sessions report their REPL type without waiting for the session lock; PID and CWD are null while busy. Reset and expired sessions disappear from the inventory. Historical executions remain available through the existing execution endpoints.

The web terminal opens one authenticated multiplexed WebSocket and subscribes to global lifecycle events. It fetches authoritative session and execution snapshots via HTTP on initial load, reconnect and invalidation, with 100 ms refresh coalescing. The session selector distinguishes running, idle, new and historical sessions. The header indicates WebSocket + HTTP or HTTP polling. When push is unavailable the terminal reconciles every 2 seconds, and when push is healthy every 10 seconds. Reload requires entering the bearer token again; command execution is never automatically retried. The token has server-wide access; this is not a multi-tenant authorization boundary.
