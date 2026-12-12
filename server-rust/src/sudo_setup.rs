//! Local-only policy assistant. No privileged writes or remote entry points.
use std::{io::{self, BufRead, IsTerminal, Write}, process::{Command, Stdio}};

const GROUPS: &[(&str, &[&str])] = &[
    ("Disk usage (specific read-only commands)", &["/usr/bin/df -h", "/usr/bin/du -xsh /"]),
    ("Systemd diagnostics", &["/usr/bin/systemctl --failed --no-pager"]),
    ("Docker diagnostics", &["/usr/bin/docker ps"]),
    ("Mentor probe", &["/usr/bin/true"]),
];

#[derive(Debug, PartialEq, Eq)]
enum SudoImplementation { Rust, Classic, Unknown }

fn implementation(version: &str) -> SudoImplementation {
    let first = version.lines().next().unwrap_or("").trim();
    if first.starts_with("sudo-rs ") { SudoImplementation::Rust }
    else if first.starts_with("Sudo version ") { SudoImplementation::Classic }
    else { SudoImplementation::Unknown }
}

fn show_version<W: Write>(out: &mut W) -> io::Result<()> {
    let result = Command::new("/usr/bin/sudo").arg("--version")
        .env("LC_ALL", "C").stdin(Stdio::null()).output()?;
    if !result.status.success() {
        return Err(io::Error::other("Could not determine sudo version"));
    }
    let version = String::from_utf8_lossy(&result.stdout);
    let kind = match implementation(&version) {
        SudoImplementation::Rust => "sudo-rs",
        SudoImplementation::Classic => "classic sudo",
        SudoImplementation::Unknown => "unknown",
    };
    writeln!(out, "Sudo implementation: {kind}")?;
    writeln!(out, "Version: {}", version.lines().next().unwrap_or("unknown").escape_default())?;
    writeln!(out, "Policy syntax: literal commands and arguments only (no wildcards or regex).")?;
    Ok(())
}

fn valid_user(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn username() -> io::Result<String> {
    let result = Command::new("/usr/bin/id").arg("-un").output()?;
    if !result.status.success() {
        return Err(io::Error::other("Could not determine current user"));
    }
    let name = String::from_utf8(result.stdout)
        .map_err(|_| io::Error::other("Invalid username encoding"))?;
    let name = name.trim();
    if !valid_user(name) || name == "root" {
        return Err(io::Error::other("Unsupported account name"));
    }
    Ok(name.to_owned())
}

fn require_terminal() -> io::Result<()> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() || !io::stderr().is_terminal() {
        return Err(io::Error::other("Run this command in a local administrative terminal"));
    }
    Ok(())
}

fn policy(user: &str, selected: &[bool]) -> io::Result<String> {
    if !valid_user(user) || user == "root" || selected.len() != GROUPS.len() {
        return Err(io::Error::other("Invalid policy selection"));
    }
    let commands: Vec<&str> = GROUPS.iter().zip(selected)
        .filter(|(_, enabled)| **enabled)
        .flat_map(|((_, commands), _)| commands.iter().copied())
        .collect();
    if commands.is_empty() {
        return Err(io::Error::other("No commands selected"));
    }
    Ok(format!("# Mentor suggested policy - review before installing\n{user} ALL=(root) NOPASSWD: {}\n", commands.join(", ")))
}

fn ask<R: BufRead, W: Write>(input: &mut R, out: &mut W, label: &str) -> io::Result<bool> {
    loop {
        write!(out, "{label} [y/N]: ")?;
        out.flush()?;
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "Setup cancelled"));
        }
        match line.trim().to_ascii_lowercase().as_str() {
            "y" | "yes" => return Ok(true),
            "" | "n" | "no" => return Ok(false),
            _ => writeln!(out, "Enter y or n.")?,
        }
    }
}

fn prepare<R: BufRead, W: Write>(input: &mut R, out: &mut W, user: &str) -> io::Result<()> {
    writeln!(out, "Mentor local sudo policy assistant for {user}")?;
    writeln!(out, "Select exact diagnostic commands. No existing permissions will be modified.")?;
    let mut selected = Vec::new();
    for (label, commands) in GROUPS {
        writeln!(out, "{label}: {}", commands.join(", "))?;
        selected.push(ask(input, out, "Include")?);
    }
    if !selected.iter().any(|x| *x) {
        writeln!(out, "No policy generated.")?;
        return Ok(());
    }
    let text = policy(user, &selected)?;
    writeln!(out, "\nProposed policy:\n{text}")?;
    writeln!(out, "Review the existing policy first with sudo -l.")?;
    writeln!(out, "An administrator may install the reviewed rules using the host's normal visudo workflow.")?;
    writeln!(out, "Mentor has not changed any files. Do not overwrite unrelated rules.")?;
    writeln!(out, "For revocation, ask the administrator to remove the reviewed rule and validate the full policy.")?;
    Ok(())
}

pub(super) fn interactive() -> io::Result<()> {
    require_terminal()?;
    let user = username()?;
    show_version(&mut io::stdout().lock())?;
    prepare(&mut io::stdin().lock(), &mut io::stdout().lock(), &user)
}

pub(super) fn show_status() -> io::Result<()> {
    require_terminal()?;
    show_version(&mut io::stdout().lock())?;
    let result = Command::new("/usr/bin/sudo").args(["-l"])
        .stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit()).status()?;
    if !result.success() {
        return Err(io::Error::other("sudo policy listing failed"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn implementation_detection() {
        assert_eq!(implementation("sudo-rs 0.2.13-0ubuntu1.3\n"), SudoImplementation::Rust);
        assert_eq!(implementation("Sudo version 1.9.16p2\nSudoers policy plugin version 1.9.16p2"), SudoImplementation::Classic);
        assert_eq!(implementation("unexpected"), SudoImplementation::Unknown);
        assert_eq!(implementation(""), SudoImplementation::Unknown);
    }
    #[test]
    fn portable_policy_has_literal_arguments() {
        let text = policy("user", &[true; 4]).unwrap();
        for c in ['*', '?', '[', ']', '^', ' {
        let text = policy("dmytro", &[true, false, true, false]).unwrap();
        assert!(text.contains("/usr/bin/df -h, /usr/bin/du -xsh /, /usr/bin/docker ps"));
        assert!(!text.contains("systemctl"));
        assert!(!text.contains("/usr/bin/true"));
    }
    #[test]
    fn invalid_policy_rejected() {
        for name in ["root", "", "a,b", "a\nb", "#1", "%wheel"] {
            assert!(policy(name, &[true; 4]).is_err());
        }
        assert!(policy("user", &[false; 4]).is_err());
        assert!(policy("user", &[true]).is_err());
    }
    #[test]
    fn defaults_do_not_generate_policy() {
        let mut out = Vec::new();
        prepare(&mut io::Cursor::new(b"\n\n\n\n"), &mut out, "user").unwrap();
        assert!(String::from_utf8(out).unwrap().contains("No policy generated."));
    }
    #[test]
    fn eof_cancels() {
        assert!(prepare(&mut io::Cursor::new(b""), &mut Vec::new(), "user").is_err());
    }
}
, '\\'] {
            assert!(!text.contains(c));
        }
        assert!(text.contains("/usr/bin/systemctl --failed --no-pager"));
        assert!(text.contains("/usr/bin/docker ps"));
    }
    #[test]
    fn exact_commands_only() {
        let text = policy("dmytro", &[true, false, true, false]).unwrap();
        assert!(text.contains("/usr/bin/df -h, /usr/bin/du -xsh /, /usr/bin/docker ps"));
        assert!(!text.contains("systemctl"));
        assert!(!text.contains("/usr/bin/true"));
    }
    #[test]
    fn invalid_policy_rejected() {
        for name in ["root", "", "a,b", "a\nb", "#1", "%wheel"] {
            assert!(policy(name, &[true; 4]).is_err());
        }
        assert!(policy("user", &[false; 4]).is_err());
        assert!(policy("user", &[true]).is_err());
    }
    #[test]
    fn defaults_do_not_generate_policy() {
        let mut out = Vec::new();
        prepare(&mut io::Cursor::new(b"\n\n\n\n"), &mut out, "user").unwrap();
        assert!(String::from_utf8(out).unwrap().contains("No policy generated."));
    }
    #[test]
    fn eof_cancels() {
        assert!(prepare(&mut io::Cursor::new(b""), &mut Vec::new(), "user").is_err());
    }
}
