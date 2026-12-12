//! How big each stream OBS plays is drawn, told to the relay playing it by MoQ (crate::inputs::relay), so that it
//! sends the rendition that suits: `moq export rtmp --rendition-selection-socket <path>` follows the size it is sent
//! there and switches renditions mid-stream, at a keyframe, so OBS's input never reconnects (CONSERVATIONTV.md in
//! conservationtv/moq).
//!
//! The agent sends each stream's size on a socket of the stream's own (moq_cli::sockets), which only a client with
//! the host's secret is admitted to: one line each, `{"width":W,"height":H}` in the show's canvas pixels, or `null`
//! for the best rendition, which is what a stream no show places gets. A client is sent the latest size as it is
//! admitted. The socket's path is the same for as long as the host runs, so a relay's arguments, and so its process,
//! never change with the size.
//!
//! A stream is switched up as soon as it is drawn larger, and down only once it has been drawn smaller for
//! [`DOWN_AFTER`], so a picture moved about doesn't switch back and forth. A stream no relay reads takes its size at
//! once, so a relay starts on the rendition it keeps (the moq CLI waits a moment for the first size).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::task::JoinHandle;

use ctv_agent_core::moq_cli::{MoqSockets, PushSocket, RenditionSize, SocketUse};

/// How big a picture is drawn, in canvas pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PictureSize {
    pub width: f64,
    pub height: f64,
}

/// How big a picture is drawn; `None` asks for the best rendition.
pub type DrawnSize = Option<PictureSize>;

/// How long a stream is drawn smaller before it is sent smaller.
const DOWN_AFTER: Duration = Duration::from_secs(10);

/// A smaller size waiting out [`DOWN_AFTER`] before it is sent.
struct Down {
    size: DrawnSize,
    timer: JoinHandle<()>,
}

/// One stream's size: what is sent, a smaller one waiting to be, and the socket the relays reading it are sent it on.
struct Stream {
    sent: DrawnSize,
    down: Option<Down>,
    socket: PushSocket,
}

/// The size each stream is drawn at, sent to its relay on the stream's rendition selection socket.
#[derive(Clone)]
pub struct DrawnSizes {
    sockets: Arc<MoqSockets>,
    streams: Arc<Mutex<BTreeMap<String, Stream>>>,
}

impl DrawnSizes {
    pub fn new(sockets: Arc<MoqSockets>) -> Self {
        Self {
            sockets,
            streams: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Where the stream's size is sent: its rendition selection socket, hosted from now on.
    pub fn path(&self, stream_id: &str) -> String {
        let mut streams = self.streams.lock();
        self.stream(&mut streams, stream_id)
            .socket
            .path()
            .to_owned()
    }

    /// The size each stream is drawn at now, by its id: `sizes` names every stream a show places, and any other stream
    /// is sent the best. `None` when no show is followed: every stream is sent the best.
    pub fn draw(&self, sizes: Option<&BTreeMap<String, DrawnSize>>) {
        let mut streams = self.streams.lock();
        let mut ids: BTreeSet<String> = streams.keys().cloned().collect();
        if let Some(sizes) = sizes {
            ids.extend(sizes.keys().cloned());
        }
        for id in ids {
            let size = sizes.and_then(|sizes| sizes.get(&id).copied()).flatten();
            self.want(&mut streams, &id, size);
        }
    }

    /// Stop sending: every stream's socket is closed, its relays let go of, and the sizes forgotten.
    pub async fn close(&self) {
        let ids: Vec<String> = {
            let mut streams = self.streams.lock();
            for stream in streams.values_mut() {
                if let Some(down) = stream.down.take() {
                    down.timer.abort();
                }
            }
            let ids = streams.keys().cloned().collect();
            streams.clear();
            ids
        };
        for id in ids {
            self.sockets.close(SocketUse::RenditionSelection, &id);
        }
    }

    /// The stream to be sent `size`: at once if it is larger in either dimension, else once it has stayed smaller.
    fn want(&self, streams: &mut BTreeMap<String, Stream>, id: &str, size: DrawnSize) {
        let stream = self.stream(streams, id);
        if same(size, stream.sent) {
            if let Some(down) = stream.down.take() {
                down.timer.abort();
            }
            return;
        }
        // Up at once; and with no relay reading it, at once either way, so the next one starts on it.
        if !covers(stream.sent, size) || stream.socket.readers() == 0 {
            if let Some(down) = stream.down.take() {
                down.timer.abort();
            }
            send(stream, size);
            return;
        }
        // Smaller: the wait starts with the first smaller size, and a later one, smaller still, is what it ends with.
        if let Some(down) = &mut stream.down {
            down.size = size;
            return;
        }
        let shared = Arc::downgrade(&self.streams);
        let key = id.to_owned();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(DOWN_AFTER).await;
            let Some(streams) = shared.upgrade() else {
                return;
            };
            let mut streams = streams.lock();
            let Some(stream) = streams.get_mut(&key) else {
                return;
            };
            if let Some(down) = stream.down.take() {
                send(stream, down.size);
            }
        });
        stream.down = Some(Down { size, timer });
    }

    fn stream<'a>(&self, streams: &'a mut BTreeMap<String, Stream>, id: &str) -> &'a mut Stream {
        streams.entry(id.to_owned()).or_insert_with(|| {
            let socket = self.sockets.rendition_selection(id);
            socket.set(&selection(None));
            Stream {
                sent: None,
                down: None,
                socket,
            }
        })
    }
}

/// Send the stream `size` from now on.
fn send(stream: &mut Stream, size: DrawnSize) {
    stream.sent = size;
    stream.socket.set(&selection(size));
}

/// The size as a line of the socket carries it: whole pixels, rounded up.
fn selection(size: DrawnSize) -> Option<RenditionSize> {
    size.map(|size| RenditionSize {
        width: size.width.ceil() as u32,
        height: size.height.ceil() as u32,
    })
}

fn same(a: DrawnSize, b: DrawnSize) -> bool {
    selection(a) == selection(b)
}

/// Whether a picture sent for `sent` is at least as large as one for `size`: the best covers everything.
fn covers(sent: DrawnSize, size: DrawnSize) -> bool {
    match (sent, size) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(sent), Some(size)) => sent.width >= size.width && sent.height >= size.height,
    }
}
