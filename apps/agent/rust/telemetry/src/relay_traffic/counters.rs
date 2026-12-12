//! What the relays' stats say of an organisation's deliveries, and the rates between two readings of them. Kept apart
//! from following the stats over MoQ ([`super::follow`]) and sampling them on a schedule ([`super::runtime`]), so it
//! can be checked on its own.

use std::collections::BTreeMap;

use serde::Deserialize;

/// What a node moved of a path, one way: `publisher` is what it sent (to viewers), `subscriber` what it received (from
/// publishers). Cumulative for as long as the node has been counting; the relay sends more counters, which are ignored,
/// and leaves out what has never moved, which is zero. `stale` is what it skipped rather than sent, because a
/// subscriber had fallen behind its live join's budget: disjoint from what it sent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Traffic {
    pub bytes: f64,
    pub frames: f64,
    pub broadcasts_started: f64,
    pub broadcasts_ended: f64,
    pub stale: Stale,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Stale {
    pub frames: f64,
}

impl Traffic {
    fn add(&mut self, side: Option<&Traffic>) {
        let Some(side) = side else { return };
        self.bytes += side.bytes;
        self.frames += side.frames;
        self.broadcasts_started += side.broadcasts_started;
        self.broadcasts_ended += side.broadcasts_ended;
        self.stale.frames += side.stale.frames;
    }
}

/// Both ways of a path, as the relay counts them.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct Sides {
    pub publisher: Option<Traffic>,
    pub subscriber: Option<Traffic>,
}

/// One stats tier of `prefix.json`: the prefix's rollup, its own broadcast and each direct child.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct Tier {
    #[serde(flatten)]
    pub rollup: Sides,
    #[serde(rename = "self")]
    pub own: Option<Sides>,
    #[serde(default)]
    pub children: BTreeMap<String, Sides>,
}

/// `prefix.json`: by stats tier (`""` the default), the prefix's rollup, its own broadcast and each direct child.
pub type Prefix = BTreeMap<String, Tier>;

/// What a node moved of one child of the root, both ways, over every tier.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ChildTraffic {
    pub received: Traffic,
    pub sent: Traffic,
}

/// One node's latest view of the root: the root it is of, as the dialed path, and each child's traffic.
#[derive(Debug, Clone, PartialEq)]
pub struct NodeTraffic {
    pub root: String,
    pub children: BTreeMap<String, ChildTraffic>,
}

/// Each node's latest view, by the relay and node it is from.
pub type Counters = BTreeMap<String, NodeTraffic>;

/// The stats tier relays count their own peering under: relay-to-relay hops, neither an exposure's traffic nor viewers.
pub const CLUSTER_TIER: &str = "cluster";

/// Each child's traffic, summed over the tenants' tiers the relay counted it in: never the relays' own peering. What
/// the node received is the subscriber side, what it sent the publisher.
pub fn children_of(prefix: &Prefix) -> BTreeMap<String, ChildTraffic> {
    let mut children: BTreeMap<String, ChildTraffic> = BTreeMap::new();
    for (name, tier) in prefix {
        if name == CLUSTER_TIER {
            continue;
        }
        for (child, sides) in &tier.children {
            let traffic = children.entry(child.clone()).or_default();
            traffic.received.add(sides.subscriber.as_ref());
            traffic.sent.add(sides.publisher.as_ref());
        }
    }
    children
}

/// The delivery a path is beneath as one of a node's children: the first segment of the path beneath the root the
/// node's view is of, or none when it is not beneath it.
fn child_of<'a>(prefix: &'a str, root: &str) -> Option<&'a str> {
    let path = prefix.trim_end_matches('/');
    let beneath = path.strip_prefix(root)?.strip_prefix('/')?;
    beneath.split('/').next()
}

/// What a node's view says of the delivery a path (with or without its trailing slash) is beneath, if anything.
fn traffic_of<'a>(view: &'a NodeTraffic, prefix: &str) -> Option<&'a ChildTraffic> {
    view.children.get(child_of(prefix, &view.root)?)
}

/// Which way traffic went: what the relays received of a delivery, and what they sent of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Received,
    Sent,
}

impl ChildTraffic {
    fn way(&self, direction: Direction) -> &Traffic {
        match direction {
            Direction::Received => &self.received,
            Direction::Sent => &self.sent,
        }
    }
}

/// The bits moved between two of a node's counts of a delivery: from zero for one new to the node, nothing for one the
/// node no longer counts, and none for one whose count went back. A count going back means the relay dropped the entry
/// and made it again (a restart, or the delivery's view made anew), which starts a fresh segment: that sample says
/// nothing of the rate.
fn moved_bits(now: Option<&Traffic>, before: Option<&Traffic>) -> Option<f64> {
    let Some(now) = now else { return Some(0.0) };
    let moved = now.bytes - before.map_or(0.0, |before| before.bytes);
    (moved >= 0.0).then_some(moved * 8.0)
}

/// Bits a second the delivery beneath `prefix` moved in `direction` between two samples, summed over the nodes that had
/// stats at both and whose counts did not go back: none when none did. A node's first state gives no rate.
pub fn rate(
    snapshot: &Counters,
    previous: &Counters,
    direction: Direction,
    prefix: &str,
    seconds: f64,
) -> Option<f64> {
    let mut bits: Option<f64> = None;
    for (node, view) in snapshot {
        // Only a node with stats at both samples has moved since one, and only if its count of the delivery went on.
        let Some(before) = previous.get(node) else {
            continue;
        };
        let now = traffic_of(view, prefix).map(|traffic| traffic.way(direction));
        let then = traffic_of(before, prefix).map(|traffic| traffic.way(direction));
        if let Some(moved) = moved_bits(now, then) {
            bits = Some(bits.unwrap_or(0.0) + moved);
        }
    }
    bits.map(|bits| bits / seconds)
}

/// How many sessions watch the delivery beneath `prefix`: on each node, the subscriptions it sends the delivery's
/// broadcasts to (started less ended), summed over nodes.
pub fn viewers(snapshot: &Counters, prefix: &str) -> f64 {
    snapshot
        .values()
        .filter_map(|view| traffic_of(view, prefix))
        .map(|traffic| (traffic.sent.broadcasts_started - traffic.sent.broadcasts_ended).max(0.0))
        .sum()
}

/// Of the frames the delivery beneath `prefix` had for its viewers between two samples, the share the relays skipped
/// because the viewers could not take them in time: `Δstale.frames / (Δframes + Δstale.frames)` of what they sent,
/// summed over the nodes that had stats at both samples and whose counts did not go back. None when none did, or when
/// they had nothing to send.
pub fn stale_share(snapshot: &Counters, previous: &Counters, prefix: &str) -> Option<f64> {
    let mut sent = 0.0;
    let mut stale = 0.0;
    for (node, view) in snapshot {
        let Some(before) = previous.get(node) else {
            continue;
        };
        // A delivery new to the node counts from zero, and one it no longer counts moved nothing, as for rates.
        let Some(now) = traffic_of(view, prefix).map(|traffic| traffic.sent) else {
            continue;
        };
        let then = traffic_of(before, prefix)
            .map(|traffic| traffic.sent)
            .unwrap_or_default();
        let frames = now.frames - then.frames;
        let skipped = now.stale.frames - then.stale.frames;
        // A count that went back is a fresh segment, which says nothing of this sample.
        if frames < 0.0 || skipped < 0.0 {
            continue;
        }
        sent += frames;
        stale += skipped;
    }
    let offered = sent + stale;
    (offered > 0.0).then(|| stale / offered)
}
