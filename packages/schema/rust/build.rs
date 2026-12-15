//! Generates the crate's constants and types from `../json`, which `pnpm --filter @conservationtv/schema generate`
//! emits from the TypeScript that defines them. Nothing here decides anything: it only renders the data as Rust.

use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use heck::{ToShoutySnakeCase, ToSnakeCase, ToUpperCamelCase};
use serde_json::Value;

fn read(json: &Path, name: &str) -> Value {
    let path = json.join(name);
    println!("cargo::rerun-if-changed={}", path.display());
    let text =
        fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .expect("an array")
        .iter()
        .map(|item| item.as_str().expect("a string").to_owned())
        .collect()
}

fn lit(text: &str) -> String {
    format!("{text:?}")
}

fn opt(value: Option<&str>) -> String {
    value.map_or_else(|| "None".to_owned(), |text| format!("Some({text:?})"))
}

/// A closed enum of strings, with its wire name both ways and every variant in order.
fn string_enum(out: &mut String, name: &str, doc: &str, values: &[String]) {
    writeln!(out, "/// {doc}").unwrap();
    writeln!(out, "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]").unwrap();
    writeln!(out, "pub enum {name} {{").unwrap();
    for value in values {
        writeln!(
            out,
            "    #[serde(rename = {})]\n    {},",
            lit(value),
            value.to_upper_camel_case()
        )
        .unwrap();
    }
    writeln!(out, "}}\n\nimpl {name} {{").unwrap();
    writeln!(
        out,
        "    /// Every value, in the order the TypeScript defines them."
    )
    .unwrap();
    let all: Vec<String> = values
        .iter()
        .map(|value| format!("Self::{}", value.to_upper_camel_case()))
        .collect();
    writeln!(
        out,
        "    pub const ALL: [Self; {}] = [{}];",
        values.len(),
        all.join(", ")
    )
    .unwrap();
    writeln!(out, "    /// Its name on the wire.\n    pub const fn as_str(self) -> &'static str {{\n        match self {{").unwrap();
    for value in values {
        writeln!(
            out,
            "            Self::{} => {},",
            value.to_upper_camel_case(),
            lit(value)
        )
        .unwrap();
    }
    writeln!(out, "        }}\n    }}").unwrap();
    writeln!(out, "    /// The value named `name`, if it is one.\n    pub fn parse(name: &str) -> Option<Self> {{\n        Self::ALL.into_iter().find(|value| value.as_str() == name)\n    }}\n}}\n").unwrap();
    writeln!(out, "impl std::fmt::Display for {name} {{\n    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {{\n        f.write_str(self.as_str())\n    }}\n}}\n").unwrap();
}

fn protocols(json: &Path) -> String {
    let data = read(json, "protocols.json");
    let table = data["protocols"].as_object().expect("protocols");
    let names: Vec<String> = table.keys().cloned().collect();
    let mut out = String::new();
    string_enum(
        &mut out,
        "Protocol",
        "A delivery protocol, such as `moq`, `webrtc` or `srt`.",
        &names,
    );
    writeln!(out, "impl Protocol {{\n    /// What is true of the protocol wherever it is used.\n    pub const fn facts(self) -> &'static ProtocolFacts {{\n        match self {{").unwrap();
    for (name, facts) in table {
        let schemes = &facts["schemes"];
        let mediamtx = &facts["mediamtx"];
        let secured = facts["secured"]
            .as_str()
            .map(|secured| format!("Some(Protocol::{})", secured.to_upper_camel_case()));
        writeln!(
            out,
            "            Self::{} => &ProtocolFacts {{ label: {}, transport: Transport::{}, secure_scheme: {}, plain_scheme: {}, secured: {}, mediamtx: {} }},",
            name.to_upper_camel_case(),
            lit(facts["label"].as_str().unwrap()),
            facts["transport"].as_str().unwrap().to_upper_camel_case(),
            opt(schemes["secure"].as_str()),
            opt(schemes["plain"].as_str()),
            secured.unwrap_or_else(|| "None".to_owned()),
            if mediamtx.is_object() {
                format!(
                    "Some(MediamtxNames {{ source: {}, destination: {} }})",
                    lit(mediamtx["source"].as_str().unwrap()),
                    lit(mediamtx["destination"].as_str().unwrap())
                )
            } else {
                "None".to_owned()
            }
        )
        .unwrap();
    }
    writeln!(out, "        }}\n    }}\n}}\n").unwrap();
    for (key, doc) in [
        (
            "agentPulls",
            "The protocols a MediaMTX the agent runs pulls into OBS, in its order of preference.",
        ),
        (
            "agentPlays",
            "Every protocol an output's agent plays into OBS, in its order of preference.",
        ),
        (
            "agentSends",
            "The protocols an agent publishes a delivery or a preview by, in its order of preference.",
        ),
        ("browserPlays", "What a member's browser plays."),
    ] {
        let list = strings(&data[key]);
        let variants: Vec<String> = list
            .iter()
            .map(|name| format!("Protocol::{}", name.to_upper_camel_case()))
            .collect();
        writeln!(
            out,
            "/// {doc}\npub const {}: [Protocol; {}] = [{}];\n",
            key.to_shouty_snake_case(),
            list.len(),
            variants.join(", ")
        )
        .unwrap();
    }
    out
}

fn reports(json: &Path) -> String {
    let data = read(json, "reports.json");
    let mut out = String::new();
    string_enum(
        &mut out,
        "SubjectKind",
        "The topology entities a subject can name.",
        &strings(&data["subjectKinds"]),
    );
    writeln!(out, "/// The metric catalogue: what the agent ships, by group, as `@conservationtv/reports` defines it.\npub mod metrics {{\n    use super::Metric;\n").unwrap();
    for (group, metrics) in data["metrics"].as_object().unwrap() {
        writeln!(
            out,
            "    /// `{group}` metrics.\n    pub mod {} {{\n        use super::Metric;",
            group.to_snake_case()
        )
        .unwrap();
        for (key, metric) in metrics.as_object().unwrap() {
            writeln!(
                out,
                "        /// {}\n        pub const {}: Metric = Metric {{ name: {}, unit: {}, label: {} }};",
                metric["label"].as_str().unwrap(),
                key.to_shouty_snake_case(),
                lit(metric["name"].as_str().unwrap()),
                lit(metric["unit"].as_str().unwrap()),
                lit(metric["label"].as_str().unwrap())
            )
            .unwrap();
        }
        writeln!(out, "    }}\n").unwrap();
    }
    writeln!(out, "}}").unwrap();
    out
}

fn chat(json: &Path) -> String {
    let data = read(json, "chat.json");
    let mut out = String::new();
    string_enum(
        &mut out,
        "ChatAudience",
        "Who may use a command, each including those after it.",
        &strings(&data["audiences"]),
    );
    string_enum(
        &mut out,
        "ChatCommandStatus",
        "What a use of a chat command came to.",
        &strings(&data["statuses"]),
    );
    string_enum(
        &mut out,
        "ChatCommandReason",
        "Why a use of a chat command didn't run.",
        &strings(&data["reasons"]),
    );
    string_enum(
        &mut out,
        "CarryResult",
        "What came of carrying out a planned use's camera commands.",
        &strings(&data["carryResults"]),
    );
    string_enum(
        &mut out,
        "StandardTarget",
        "What a standard command acts on, which its rest is counted per.",
        &strings(&data["standardTargets"]),
    );
    string_enum(
        &mut out,
        "StandardGroup",
        "The groups the standard commands are listed in.",
        &strings(&data["standardGroups"]),
    );
    let commands = data["standardCommands"].as_array().unwrap();
    writeln!(out, "/// The standard chat commands, as they are when an organisation hasn't changed them.\npub const STANDARD_COMMANDS: [StandardCommand; {}] = [", commands.len()).unwrap();
    for command in commands {
        let aliases: Vec<String> = strings(&command["aliases"])
            .iter()
            .map(|alias| lit(alias))
            .collect();
        writeln!(
            out,
            "    StandardCommand {{ name: {}, aliases: &[{}], group: StandardGroup::{}, target: StandardTarget::{}, usage: {}, description: {}, audience: ChatAudience::{}, cooldown_seconds: {} }},",
            lit(command["name"].as_str().unwrap()),
            aliases.join(", "),
            command["group"].as_str().unwrap().to_upper_camel_case(),
            command["target"].as_str().unwrap().to_upper_camel_case(),
            lit(command["usage"].as_str().unwrap()),
            lit(command["description"].as_str().unwrap()),
            command["audience"].as_str().unwrap().to_upper_camel_case(),
            command["cooldownSeconds"]
        )
        .unwrap();
    }
    writeln!(out, "];").unwrap();
    out
}

fn cameras(json: &Path) -> String {
    let data = read(json, "cameras.json");
    let mut out = String::new();
    string_enum(
        &mut out,
        "CameraMove",
        "The ways a camera can be moved.",
        &strings(&data["moves"]),
    );
    string_enum(
        &mut out,
        "CameraAxis",
        "The axes a camera moves on.",
        &strings(&data["axes"]),
    );
    string_enum(
        &mut out,
        "CameraGrantPriority",
        "Whose command it is, when two would move the same camera.",
        &strings(&data["grant"]["priorities"]),
    );
    let grant = &data["grant"];
    writeln!(out, "/// The JWT claim a grant's scope is carried in.\npub const CAMERA_GRANT_CLAIM: &str = {};", lit(grant["claim"].as_str().unwrap())).unwrap();
    writeln!(out, "/// The header a command's grant is presented in.\npub const CAMERA_GRANT_HEADER: &str = {};", lit(grant["header"].as_str().unwrap())).unwrap();
    writeln!(out, "/// How grants are signed, as JOSE names it.\npub const CAMERA_GRANT_ALGORITHM: &str = {};", lit(grant["algorithm"].as_str().unwrap())).unwrap();
    writeln!(
        out,
        "/// The longest alias a camera has.\npub const MAX_ALIAS_LENGTH: usize = {};",
        data["aliases"]["maxLength"]
    )
    .unwrap();
    writeln!(
        out,
        "/// The most aliases a camera has.\npub const MAX_ALIASES: usize = {};",
        data["aliases"]["maxCount"]
    )
    .unwrap();
    out
}

fn moq(json: &Path) -> String {
    let data = read(json, "moq.json");
    let mut out = String::new();
    for (key, doc) in [
        (
            "generation",
            "The MoQ generation every part of the platform runs: upstream's minor.",
        ),
        ("relayVersion", "The relay release at that generation."),
        (
            "relayImage",
            "The relay image the fleet runs, pinned by digest.",
        ),
        (
            "cliVersion",
            "conservation.tv's build of the moq CLI at that generation (conservationtv/moq, tag `v<this>`).",
        ),
        ("wire", "The wire version every hop speaks."),
    ] {
        writeln!(
            out,
            "/// {doc}\npub const MOQ_{}: &str = {};",
            key.to_shouty_snake_case(),
            lit(data[key].as_str().unwrap())
        )
        .unwrap();
    }
    out
}

/// A number as an `f64` literal.
fn number(value: &Value) -> String {
    format!("{:?}", value.as_f64().expect("a number"))
}

fn metric_literal(metric: &Value) -> String {
    format!(
        "Metric {{ name: {}, unit: {}, label: {} }}",
        lit(metric["name"].as_str().unwrap()),
        lit(metric["unit"].as_str().unwrap()),
        lit(metric["label"].as_str().unwrap())
    )
}

fn band_literal(band: &Value) -> String {
    let threshold = |name: &str| {
        band.get(name).map_or_else(
            || "None".to_owned(),
            |value| format!("Some({})", number(value)),
        )
    };
    format!(
        "Band {{ degraded: {}, unhealthy: {} }}",
        threshold("degraded"),
        threshold("unhealthy")
    )
}

fn is_metric(value: &Value) -> bool {
    ["name", "unit", "label"]
        .iter()
        .all(|key| value.get(key).is_some_and(Value::is_string))
}

fn is_band(value: &Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.iter().all(|(key, value)| {
            matches!(key.as_str(), "degraded" | "unhealthy") && value.is_number()
        })
    })
}

/// One entry of the health table, as Rust: a number, a metric, a band, a check, a free share, a metric's band (with
/// any number beside it, as a constant of its own), or a module of more entries.
fn health_entry(out: &mut String, key: &str, value: &Value, depth: usize) {
    let indent = "    ".repeat(depth);
    let name = key.to_shouty_snake_case();
    if value.is_number() {
        writeln!(out, "{indent}pub const {name}: f64 = {};", number(value)).unwrap();
    } else if is_metric(value) {
        writeln!(
            out,
            "{indent}pub const {name}: Metric = {};",
            metric_literal(value)
        )
        .unwrap();
    } else if is_band(value) {
        writeln!(
            out,
            "{indent}pub const {name}: Band = {};",
            band_literal(value)
        )
        .unwrap();
    } else if let Some(kind) = value.get("kind").and_then(Value::as_str) {
        let of = value.get("of").and_then(Value::as_str).unwrap_or("avg");
        let whole = value.get("whole").and_then(Value::as_bool).unwrap_or(false);
        writeln!(
            out,
            "{indent}pub const {name}: CheckRule = CheckRule {{ kind: CheckKind::{}, metric: {}, over: {}, of: Statistic::{}, whole: {whole}, band: {} }};",
            kind.to_upper_camel_case(),
            metric_literal(&value["metric"]),
            number(&value["over"]),
            of.to_upper_camel_case(),
            band_literal(&value["band"])
        )
        .unwrap();
    } else if value.get("free").is_some() {
        writeln!(
            out,
            "{indent}pub const {name}: FreeShareRule = FreeShareRule {{ label: {}, free: {}, total: {}, band: {} }};",
            lit(value["label"].as_str().unwrap()),
            metric_literal(&value["free"]),
            metric_literal(&value["total"]),
            band_literal(&value["band"])
        )
        .unwrap();
    } else if let (Some(metric), Some(band)) = (value.get("metric"), value.get("band")) {
        writeln!(
            out,
            "{indent}pub const {name}: MetricBand = MetricBand {{ metric: {}, band: {} }};",
            metric_literal(metric),
            band_literal(band)
        )
        .unwrap();
        for (beside, number) in value.as_object().unwrap() {
            if beside != "metric" && beside != "band" {
                health_entry(out, &format!("{key}_{beside}"), number, depth);
            }
        }
    } else {
        let module = key.to_snake_case();
        writeln!(out, "{indent}pub mod {module} {{").unwrap();
        writeln!(
            out,
            "{indent}    #[allow(unused_imports)]\n{indent}    use super::*;"
        )
        .unwrap();
        for (inner, value) in value.as_object().expect("an object") {
            health_entry(out, inner, value, depth + 1);
        }
        writeln!(out, "{indent}}}").unwrap();
    }
}

fn health(json: &Path) -> String {
    let data = read(json, "health.json");
    let mut out = String::new();
    for (key, value) in data.as_object().unwrap() {
        health_entry(&mut out, key, value, 0);
    }
    out
}

/// A JSON Schema as Rust types, by typify, after taking out the `$schema` and `title` typify reads as a name.
fn types(json: &Path, files: &[&str]) -> String {
    let mut space =
        typify::TypeSpace::new(typify::TypeSpaceSettings::default().with_struct_builder(false));
    for file in files {
        let schema = read(json, file);
        let schema: schemars::schema::RootSchema =
            serde_json::from_value(schema).expect("a JSON Schema");
        space.add_root_schema(schema).expect("typify");
    }
    let file: syn::File = syn::parse2(space.to_stream()).expect("typify's output");
    prettyplease::unparse(&file)
}

fn main() {
    let json = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../json");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    for (name, code) in [
        ("protocols.rs", protocols(&json)),
        ("reports.rs", reports(&json)),
        ("chat.rs", chat(&json)),
        ("cameras.rs", cameras(&json)),
        ("moq.rs", moq(&json)),
        ("health.rs", health(&json)),
        (
            "types.rs",
            types(
                &json,
                &["camera-grant.schema.json", "ctv-stream.schema.json"],
            ),
        ),
    ] {
        fs::write(out.join(name), code).unwrap();
    }
}
