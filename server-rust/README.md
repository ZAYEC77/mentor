# Mentor Rust runner

Linux native runner, compatible with the existing extension API. Build with cargo build --release in this directory. Run target/release/mentor-server --config mentor.example.toml as a non-root user. The server generates a cryptographically random 64-character token on every startup and prints it to stderr. Set MENTOR_TOKEN (at least 32 characters) explicitly for stable credentials across restarts. Treat startup logs as secrets. Add the URL and token in the extension. Default bind is loopback port 8090. For remote access use a trusted VPN address and preferably TLS.

Bash must be installed for Bash REPL; no external base64 utility is needed. Python 3 is needed only for Python REPL, which uses its standard library for decoding. By default inherit_env is true to pass the host environment (except MENTOR_TOKEN); this exposes other environment secrets to executed code. Native execution is not a sandbox. Never expose this service publicly or run as root. Session state is in memory. Interactive input and background jobs are unsupported. Timeout defaults to 300 seconds (valid range 1–1800). Long executions require an updated extension; the legacy extension disconnects after 25 seconds. Set inherit_env = false for isolated execution.

For systemd user services use ExecStart=/absolute/path/mentor-server --config /absolute/path/mentor.toml, Restart=on-failure, and WantedBy=default.target. Use a private EnvironmentFile with MENTOR_TOKEN for stable credentials; restrict journal access. Enable with systemctl --user enable --now mentor.service. Enable lingering if startup before login is needed.

Docker, SSH, Zsh and Windows are not implemented in this initial version.

Set `login_shell = true` in the TOML configuration to start Bash as a login shell, loading system and user login profiles. Default is false. Profiles can modify PATH, cwd and output; use only trusted profiles. Python is unaffected.
