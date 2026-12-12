//! `ctv-agent seed <lite|publisher|heavy> <directory>`: fills a binary cache for the agent (`AGENT_BINARY_CACHE`) with a
//! variant's binaries, for the platform it runs on, as the TypeScript runner's `seed.ts` did. The image's build runs it
//! for the platform it's built for (apps/agent/docker/Dockerfile).

use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use ctv_agent_core::Cancel;
use ctv_agent_core::binaries::manifests::{BinaryVariant, seed_binary_cache};
use ctv_agent_core::binaries::platform;

/// The subcommand's name, as the first argument.
pub const COMMAND: &str = "seed";

/// How long seeding may take before it gives up.
const TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Seeds the cache `arguments` (the variant and the directory) name.
pub fn run(arguments: &[String]) -> ExitCode {
    let (Some(variant), Some(directory), None) =
        (arguments.first(), arguments.get(1), arguments.get(2))
    else {
        return usage();
    };
    let Some(parsed) = BinaryVariant::parse(variant) else {
        return usage();
    };
    let directory = match std::path::absolute(Path::new(directory)) {
        Ok(directory) => directory,
        Err(error) => {
            eprintln!("{directory} can't be resolved: {error}");
            return ExitCode::FAILURE;
        }
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("a Tokio runtime starts");
    let cancel = Cancel::new();
    let seeded = runtime.block_on(async {
        tokio::select! {
            seeded = seed_binary_cache(&directory, parsed, cancel.clone()) => seeded,
            () = tokio::time::sleep(TIMEOUT) => {
                cancel.cancel();
                Err(anyhow::anyhow!("Seeding took longer than {} minutes", TIMEOUT.as_secs() / 60))
            }
        }
    });
    match seeded {
        Ok(seeded) => {
            let installed = if seeded.installed.is_empty() {
                "nothing".to_owned()
            } else {
                seeded.installed.join(", ")
            };
            println!("{variant}: installed {installed}");
            if !seeded.skipped.is_empty() {
                println!(
                    "{variant}: no release for {}: {}",
                    platform(),
                    seeded.skipped.join(", ")
                );
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!(
                "{variant}: seeding {} failed: {error:#}",
                directory.display()
            );
            ExitCode::FAILURE
        }
    }
}

fn usage() -> ExitCode {
    eprintln!("Usage: ctv-agent seed <lite|publisher|heavy> <directory>");
    ExitCode::from(2)
}
