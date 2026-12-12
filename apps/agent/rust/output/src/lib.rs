//! The agent's output: what it sends out, through an OBS the machine runs and the agent does not manage. Its keys,
//! from the configuration's `output` and `show` sections ([`configuration`]):
//!
//! ```text
//!   obs       OBS, reached over obs-websocket at `AGENT_OBS_URL`, kept streaming whatever is on its programme to the
//!             program MediaMTX, between it and the channels, previews and recordings it goes to, and the exposures it
//!             plays; and the programme's reports ([`obs`], [`program`], [`inputs`]). It drives no scenes;
//!   channels  what the channels' platforms say of them, which needs no OBS ([`channels`]);
//!   show      the show driving OBS's scenes, its layers stacked by vignette, while the output follows one ([`show`]).
//!             Without it, something outside the studio drives them, or nothing does.
//! ```
//!
//! What draws the programme is behind a seam ([`renderer::ProgramRenderer`]): OBS ([`obs::ObsRenderer`]), or
//! vignette's native runtime ([`native::NativeRenderer`]), as the output says; under the native one, the `show` key
//! stacks its layers into the same process. The chat key is not here.
//!
//! The public surface, for the agent binary:
//!
//! ```text
//!   obs::ObsRuntime::new(ctx)                      the `obs` key's runtime (Spec spec::ObsSpec, Status SystemObsRuntime)
//!   show::ShowRuntime::new(ctx, &obs)              the `show` key's (Spec SystemShow, Status SystemShowRuntime), driving
//!                                                  the OBS of the `obs` key's runtime
//!   channels::ChannelStatsRuntime::new(&ctx)       the `channels` key's (Spec SystemChannels, Status SampledStatus)
//!   specs(&configuration, &ctx, &mut leases)       the three keys' specs (OutputSpecs, each optional), with
//!                                                  OutputLeases::default() kept between configurations
//! ```
//!
//! Each runtime is made inside a Tokio runtime. The program MediaMTX runs the agent's own executable as its inputs'
//! demand launcher (`<agent> mediamtx-hold <port> <secret>`, ctv_mediamtx::hold): the binary must hand that command
//! to `ctv_mediamtx::hold::run_launcher` before anything else. The native runtime runs it as its `ctv-stream` plugin
//! too: the binary must hand that to `native::source::run` when `native::source::requested` says so.

pub mod channels;
pub mod configuration;
pub mod inputs;
pub mod moq;
pub mod native;
pub mod obs;
pub mod program;
pub mod renderer;
pub mod show;
pub mod spec;

pub use channels::ChannelStatsRuntime;
pub use configuration::{OutputLeases, OutputSpecs, specs};
pub use obs::ObsRuntime;
pub use show::ShowRuntime;
