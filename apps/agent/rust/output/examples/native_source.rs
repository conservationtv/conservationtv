//! Link just the output crate for source-plugin experiments (tools/native-renderer).
fn main() -> std::process::ExitCode {
    ctv_agent_output::native::source::run()
}
