#[tokio::main]
async fn main() -> anyhow::Result<()> {
    axis_simulator::cli::run(None).await
}
