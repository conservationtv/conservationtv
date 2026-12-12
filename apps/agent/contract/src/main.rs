//! Writes the agent contract's documents into `contracts/` beside this crate (or `--out <dir>`): `openapi.json`, the
//! release bundle `api-contracts` checks and snapshots and the agent serves; `operations.json`, the manifest a
//! handshake reads; and `inputs.json`, what the Rust SDK reads the spec's defaults from. With `--check`, writes
//! nothing and fails if any of them isn't what it would write.

use std::path::PathBuf;
use std::process::ExitCode;

use ctv_agent_contract::document::generate;

fn main() -> ExitCode {
    let mut check = false;
    let mut out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("contracts");
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" => check = true,
            "--out" => match args.next() {
                Some(dir) => out = PathBuf::from(dir),
                None => {
                    eprintln!("--out needs a directory");
                    return ExitCode::from(2);
                }
            },
            _ => {
                eprintln!("Usage: ctv-agent-contract [--check] [--out <dir>]");
                return ExitCode::from(2);
            }
        }
    }
    let documents = generate();
    let files = [
        ("openapi.json", documents.bundle),
        ("operations.json", documents.manifest),
        ("inputs.json", documents.inputs),
    ];
    let mut stale = Vec::new();
    for (name, text) in files {
        let path = out.join(name);
        if check {
            if std::fs::read_to_string(&path).ok().as_deref() != Some(text.as_str()) {
                stale.push(path.display().to_string());
            }
        } else if let Err(error) =
            std::fs::create_dir_all(&out).and_then(|()| std::fs::write(&path, text))
        {
            eprintln!("Couldn't write {}: {error}", path.display());
            return ExitCode::FAILURE;
        }
    }
    if !stale.is_empty() {
        eprintln!(
            "Not what the agent contract generates (run `cargo run -p ctv-agent-contract`): {}",
            stale.join(", ")
        );
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
