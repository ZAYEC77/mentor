# Mentor Rust runner

Linux and macOS native runner, compatible with the existing extension API. Build with cargo build --release in this directory. Run target/release/mentor-server --config mentor.example.toml as a non-root user. The server generates a cryptographically random 64-character token on every startup and prints it to stderr. Set MENTOR_TOKEN (at least 32 characters) explicitly for stable credentials across restarts. Treat startup logs as secrets. Add the URL and token in the extension. Default bind is loopback port 8090. For remote access use a trusted VPN address and preferably TLS.

Bash must be installed for Bash REPL; no external base64 utility is needed. Python 3 is needed only for Python REPL, which uses its standard library for decoding. By default inherit_env is true to pass the host environment (except MENTOR_TOKEN); this exposes other environment secrets to executed code. Native execution is not a sandbox. Never expose this service publicly or run as root. Session state is in memory. Interactive input and background jobs are unsupported. Timeout defaults to 300 seconds (valid range 1–1800). Long executions require an updated extension; the legacy extension disconnects after 25 seconds. Set inherit_env = false for isolated execution.

For systemd user services use ExecStart=/absolute/path/mentor-server --config /absolute/path/mentor.toml, Restart=on-failure, and WantedBy=default.target. Use a private EnvironmentFile with MENTOR_TOKEN for stable credentials; restrict journal access. Enable with systemctl --user enable --now mentor.service. Enable lingering if startup before login is needed.

Docker, SSH, Zsh and Windows are not implemented in this initial version.

Set `login_shell = true` in the TOML configuration to start Bash as a login shell, loading system and user login profiles. Default is false. Profiles can modify PATH, cwd and output; use only trusted profiles. Python is unaffected.

## Interactive startup

Run without a configuration file:

    ./target/release/mentor-server

Select an active IPv4 or IPv6 interface address, then configure the port, initial working directory, environment inheritance, Bash login shell, default execution timeout and idle session lifetime. Press Enter to accept the displayed defaults. The interactive working directory defaults to the directory from which you start the server; the TOML default remains /tmp. Loopback is the safe default; binding a non-loopback address requires explicit confirmation. The settings apply to the current process only. The token is generated at startup as before, unless MENTOR_TOKEN is set.

For unattended startup, always pass --config. Without a terminal and without a config file the server exits with an explanation rather than waiting for input. Existing TOML files continue to work without prompts.

## Web terminal

Open `/terminal` on the same server address and enter the server token. Select an existing persistent session from recent executions, or create a new session. The console uses the same execution API and interpreter state as the extension, with live polling and cancellation. The most recent 20 executions are rendered; command text and output are held in the bounded in-memory execution registry, not persisted. The browser keeps the token in memory only. The page is embedded in the binary and has no external assets. This is a command-oriented REPL viewer, not a PTY: interactive stdin, terminal resize and full-screen applications are not supported. Only use on a trusted network.

## Passwordless sudo (existing system policy)

Mentor always runs as a regular user. To opt into reporting existing passwordless sudo permissions, set `sudo_mode = "existing"` in the TOML config or select `existing` during interactive setup and confirm the warning. The default is `disabled`, which disables the probe, not OS permissions.

An administrator must configure any needed sudo permissions separately using the host's normal `visudo` workflow. Prefer a dedicated account and a narrowly scoped command policy. Enter your password only in the local administrative terminal if sudo requests it; never put it in Mentor, its configuration, a REPL command, or the browser. Mentor does not install sudoers rules, store passwords, or enable sudo remotely.

The authenticated REPL discovery endpoint probes `/usr/bin/sudo -k -n /usr/bin/true` with closed stdin and a two-second timeout. The `-k` option ignores cached authentication for this invocation. The result is `available`, `unavailable`, or `disabled`. A positive result applies only to the probe command, not arbitrary commands; a negative result does not exclude command-specific permissions. The browser shows the last discovery result; refresh the server in the popup to recheck.

Use `sudo -n` with a command explicitly permitted by your system policy. If authorization is absent, the command fails rather than asking for a password. Persistent NOPASSWD policies survive server restarts and reboot. Revoke permissions locally with the administrator's sudoers workflow, and stop Mentor and terminate any existing privileged processes if access must be withdrawn. Unrestricted sudo makes the Mentor bearer token effectively a root credential; do not expose the server to untrusted networks. Cancellation of privileged descendants is not guaranteed by the unprivileged server.

## Local sudo policy assistant

Run `./target/release/mentor-server --sudo-status` in your administrative terminal to list the current account's effective sudo policy. Sudo itself may request your password. The runner does not capture it and does not start the HTTP listener.

Run `./target/release/mentor-server --sudo-setup` to interactively select exact diagnostic commands and print a proposed policy for administrator review. All selections default to no. This intentionally does not install, overwrite or remove system files. Use your normal administrator-approved visudo workflow to apply or revoke reviewed rules, and validate the whole policy. Existing files, including /etc/sudoers.d/90-mentor, are untouched. No remote API is provided. Do not confuse the diagnostic selections with unrestricted Docker or systemd administration, which may provide root-equivalent access. The proposal does not replace existing rules or reduce existing privileges.

### sudo-rs compatibility

The local CLI displays the implementation and version from `/usr/bin/sudo --version`. Both classic sudo and sudo-rs use the same conservative literal-argument policy template. In particular, sudo-rs 0.2.13 rejects wildcard and regex command arguments; Mentor does not generate either. Unknown implementations are reported as unknown rather than assumed compatible. The administrator must validate the final host policy with its installed visudo. Detection is informational, not a claim that any command is authorized.
