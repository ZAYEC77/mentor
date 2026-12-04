//! Lightweight, dependency-free diagnostics. Never pass command or output text here.
use std::{fmt, sync::OnceLock, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Level { Off, Warn, Info, Debug, Trace }

fn parse_level(value: &str) -> Level {
    match value.trim().to_ascii_lowercase().as_str() {
        "off" | "error" => Level::Off,
        "warn" => Level::Warn,
        "debug" => Level::Debug,
        "trace" => Level::Trace,
        _ => Level::Info,
    }
}

fn level() -> Level {
    static LEVEL: OnceLock<Level> = OnceLock::new();
    *LEVEL.get_or_init(|| parse_level(&std::env::var("RUST_LOG").unwrap_or_default()))
}

pub fn millis(duration: Duration) -> f64 { duration.as_secs_f64() * 1000.0 }

#[derive(Clone)]
pub struct Trace { id: String, start: Instant }

impl Trace {
    pub fn new(id: String) -> Self { Self::from_start(id, Instant::now()) }
    pub fn from_start(id: String, start: Instant) -> Self { Self { id, start } }
    pub fn elapsed(&self) -> Duration { self.start.elapsed() }
    fn emit(&self, severity: &str, event: &str, fields: fmt::Arguments<'_>) {
        use std::io::Write;
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        // A disconnected log sink must not panic or change the execution result.
        let _ = writeln!(std::io::stderr().lock(),
            "ts_ms={timestamp} level={severity} event={event} request_id={} elapsed_ms={:.3} {fields}",
            self.id, millis(self.elapsed()));
    }
    pub fn debug(&self, event: &str, fields: fmt::Arguments<'_>) {
        if level() >= Level::Debug { self.emit("DEBUG", event, fields); }
    }
    pub fn summary(&self, event: &str, duration: Duration, fields: fmt::Arguments<'_>) {
        let (threshold, severity) = if duration >= Duration::from_secs(1) {
            (Level::Warn, "WARN")
        } else { (Level::Info, "INFO") };
        if level() >= threshold {
            self.emit(severity, event, format_args!("duration_ms={:.3} {fields}", millis(duration)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn levels_and_units() {
        assert_eq!(parse_level("DEBUG"), Level::Debug);
        assert_eq!(parse_level("off"), Level::Off);
        assert_eq!(parse_level(""), Level::Info);
        assert_eq!(parse_level("warn"), Level::Warn);
        assert_eq!(millis(Duration::from_micros(1250)), 1.25);
    }
    #[test]
    fn cloned_trace_preserves_correlation() {
        let trace = Trace::new("test".to_owned());
        let cloned = trace.clone();
        assert_eq!(trace.id, cloned.id);
        assert_eq!(trace.start, cloned.start);
    }
}
