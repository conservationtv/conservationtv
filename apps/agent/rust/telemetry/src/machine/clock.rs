//! The machine's clock against the time servers it follows, as its time service says, so a wrong agent clock is a
//! finding about the device rather than a mystery about every camera on it (`machine.clock.offset`): chrony's
//! `chronyc tracking` where it is installed (Linux, and macOS with chrony), and Windows Time's `w32tm /stripchart`
//! against the server it is configured with. Nothing where neither is installed or answers.

use std::time::Duration;

/// How long the time service has to answer.
const TIMEOUT: Duration = Duration::from_secs(5);

/// The offset `chronyc tracking` gives, in milliseconds, positive when the machine's clock is ahead: its `System time`
/// line, `0.000012345 seconds fast of NTP time` (ahead) or `slow`. None when the output has no such line.
pub fn chronyc_offset_ms(output: &str) -> Option<f64> {
    for line in output.lines() {
        let Some(rest) = line.strip_prefix("System time") else {
            continue;
        };
        let Some(rest) = rest.trim_start().strip_prefix(':') else {
            continue;
        };
        let mut words = rest.split_whitespace();
        let seconds = words.next()?;
        if !seconds.chars().all(|c| c.is_ascii_digit() || c == '.')
            || words.next() != Some("seconds")
        {
            continue;
        }
        let direction = words.next()?;
        if words.next() != Some("of") || words.next() != Some("NTP") || words.next() != Some("time")
        {
            continue;
        }
        let ms = seconds.parse::<f64>().ok()? * 1000.0;
        if !ms.is_finite() {
            return None;
        }
        return match direction {
            "fast" => Some(ms),
            "slow" => Some(-ms),
            _ => continue,
        };
    }
    None
}

/// A `w32tm /stripchart` sample line's offset in seconds: `12:00:00, +00.0123456s`.
fn w32tm_sample(line: &str) -> Option<f64> {
    let (time, rest) = line.split_once(',')?;
    let parts: Vec<&str> = time.split(':').collect();
    let digits = |part: &str, min: usize, max: usize| {
        (min..=max).contains(&part.len()) && part.chars().all(|c| c.is_ascii_digit())
    };
    if parts.len() != 3
        || !digits(parts[0], 1, 2)
        || !digits(parts[1], 2, 2)
        || !digits(parts[2], 2, 2)
    {
        return None;
    }
    let number = rest.trim().strip_suffix('s')?;
    let unsigned = number.strip_prefix(['+', '-']).unwrap_or(number);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, "0"));
    if whole.is_empty()
        || fraction.is_empty()
        || !(whole
            .chars()
            .chain(fraction.chars())
            .all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    number.parse().ok()
}

/// The offset `w32tm /stripchart … /dataonly` gives, in milliseconds, positive when the machine's clock is ahead: its
/// last sample line is how far the server's clock is from the machine's (positive when the machine's is behind), so its
/// sign is turned. None when there is no sample: the server did not answer.
pub fn w32tm_offset_ms(output: &str) -> Option<f64> {
    let seconds = output.lines().rev().find_map(w32tm_sample)?;
    let ms = seconds * 1000.0;
    ms.is_finite().then_some(-ms)
}

/// The server Windows Time follows, from `w32tm /query /source`: none when it follows the local clock alone.
fn w32tm_source(output: &str) -> Option<String> {
    let source = output.trim().split(',').next()?.trim();
    let lower = source.to_lowercase();
    if source.is_empty() || lower.contains("local cmos clock") || lower.contains("free-running") {
        return None;
    }
    Some(source.to_owned())
}

/// What a command wrote, or none when it is not installed, fails or takes too long.
async fn output(command: &str, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(command);
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW, as Node's `windowsHide`.
        cmd.creation_flags(0x0800_0000);
    }
    let result = tokio::time::timeout(TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !result.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&result.stdout).into_owned())
}

/// The machine's clock offset from its time service, in milliseconds (positive when ahead); none where it can't say.
pub async fn machine_clock_offset_ms() -> Option<f64> {
    if cfg!(windows) {
        let source = w32tm_source(
            &output("w32tm", &["/query", "/source"])
                .await
                .unwrap_or_default(),
        )?;
        let computer = format!("/computer:{source}");
        let chart = output(
            "w32tm",
            &["/stripchart", &computer, "/samples:1", "/dataonly"],
        )
        .await?;
        return w32tm_offset_ms(&chart);
    }
    let tracking = output("chronyc", &["tracking"]).await?;
    chronyc_offset_ms(&tracking)
}
