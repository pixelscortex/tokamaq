//! One path for every failure Tokamaq reports: Rust panics, plugin functions and
//! the interface. Text is scrubbed here because OTLP export does not redact.
use regex::Regex;
use std::{
    borrow::Cow,
    panic::PanicHookInfo,
    sync::{LazyLock, Once},
};

/// Kept out of the default stderr output, where stacks would bury everything else.
pub(crate) const TARGET: &str = "tokamaq::error";
const MESSAGE_BYTES: usize = 2 * 1024;
const STACK_BYTES: usize = 32 * 1024;

/// A failure, named after the OpenTelemetry exception attributes.
#[derive(Clone, Copy, Debug, Default)]
pub struct ErrorReport<'a> {
    /// Where it was caught, e.g. `window.error` or `plugin.query`.
    pub source: &'a str,
    pub kind: &'a str,
    pub message: &'a str,
    pub stack: Option<&'a str>,
    pub plugin: Option<&'a str>,
    pub function: Option<&'a str>,
}

/// Record a failure with its stack. Never include arguments or file contents.
pub fn report_error(report: &ErrorReport<'_>) {
    let message = scrub(report.message, MESSAGE_BYTES);
    let stack = report.stack.map(|stack| scrub(stack, STACK_BYTES));
    tracing::error!(
        target: TARGET,
        source = report.source,
        exception.r#type = report.kind,
        exception.message = &*message,
        exception.stacktrace = stack.as_deref(),
        plugin.id = report.plugin,
        plugin.function = report.function,
        "{message}"
    );
}

/// Engine errors carry the stack after the message. Split at the first frame.
pub fn split_stack(text: &str) -> (&str, Option<&str>) {
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        if start > 0 && line.trim_start().starts_with("at ") {
            return (text[..start].trim_end(), Some(text[start..].trim_end()));
        }
        start += line.len();
    }
    (text, None)
}

fn scrub(text: &str, limit: usize) -> String {
    static RULES: LazyLock<[(Regex, &str); 4]> = LazyLock::new(|| {
        [
            (r"(?i)\b(bearer|basic)\s+[\w.~+/=-]{8,}", "$1 [redacted]"),
            (r"(://)[^\s/@]+@", "$1[redacted]@"),
            (
                r#"(?i)([\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)["']?\s*[=:]\s*["']?)[^\s"'&,;)}]{4,}"#,
                "$1[redacted]",
            ),
            (
                r"\b(?:sk-|sk_|gh[pousr]_|github_pat_|xox[a-z]-|lin_api_|AKIA|eyJ)[\w.-]{12,}",
                "[redacted]",
            ),
        ]
        .map(|(pattern, with)| (Regex::new(pattern).expect("valid scrub pattern"), with))
    });
    let mut text = Cow::Borrowed(truncate(text, limit));
    for (rule, with) in RULES.iter() {
        if let Cow::Owned(next) = rule.replace_all(&text, *with) {
            text = Cow::Owned(next);
        }
    }
    text.into_owned()
}

fn truncate(text: &str, limit: usize) -> &str {
    let mut end = limit.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Report panics, then run the hook that was installed before.
pub(crate) fn install_panic_hook() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            report_panic(info);
            previous(info);
        }));
    });
}

fn report_panic(info: &PanicHookInfo<'_>) {
    let text = info.payload_as_str().unwrap_or("panic");
    let message = match info.location() {
        Some(at) => format!("{text} ({}:{})", at.file(), at.line()),
        None => text.to_owned(),
    };
    let stack = std::backtrace::Backtrace::force_capture().to_string();
    report_error(&ErrorReport {
        source: "rust.panic",
        kind: "panic",
        message: &message,
        stack: Some(&stack),
        ..ErrorReport::default()
    });
    // The process may not live long enough for the writer to catch up.
    crate::file_sink::flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrub_removes_credentials_and_keeps_the_rest() {
        let cases = [
            ("Bearer abcdefghijk failed", "Bearer [redacted] failed"),
            ("GET https://me:pw@host/x", "GET https://[redacted]@host/x"),
            ("access_token=abcd1234&x=1", "access_token=[redacted]&x=1"),
            (r#"{"apiKey":"abcd1234"}"#, r#"{"apiKey":"[redacted]"}"#),
            ("bad key sk-abcdefghijklmnop", "bad key [redacted]"),
            ("at list (threads.ts:12:4)", "at list (threads.ts:12:4)"),
            ("Unexpected token in JSON", "Unexpected token in JSON"),
        ];
        for (input, expected) in cases {
            assert_eq!(scrub(input, 1024), expected);
        }
        assert_eq!(scrub("aé", 2), "a");
    }

    #[test]
    fn split_stack_separates_the_message_from_its_frames() {
        assert_eq!(
            split_stack(
                "no thread\nin space\n    at get (threads.ts:3:1)\n    at run (a.ts:1:1)\n"
            ),
            (
                "no thread\nin space",
                Some("    at get (threads.ts:3:1)\n    at run (a.ts:1:1)")
            )
        );
        assert_eq!(split_stack("at the start"), ("at the start", None));
    }
}
