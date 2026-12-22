//! The platforms and components of one Xcode, from `xcodebuild` and `simctl`, and the calls that get and delete them.

use std::path::PathBuf;

use serde_json::Value;

use super::{Call, Developer, Problem, Tools, Xcode, application_of, error_line, json, selected_developer_dir};

const XCODEBUILD: &str = "/usr/bin/xcodebuild";
const METAL: &str = "metalToolchain";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    MacOs,
    Ios,
    WatchOs,
    TvOs,
    VisionOs,
}

impl Platform {
    const ALL: [Platform; 5] = [Platform::MacOs, Platform::Ios, Platform::WatchOs, Platform::TvOs, Platform::VisionOs];

    /// The name `xcodebuild -downloadPlatform` takes.
    fn name(self) -> &'static str {
        match self {
            Platform::MacOs => "macOS",
            Platform::Ios => "iOS",
            Platform::WatchOs => "watchOS",
            Platform::TvOs => "tvOS",
            Platform::VisionOs => "visionOS",
        }
    }

    /// The platforms of its SDK and of its simulator runtimes.
    fn identifiers(self) -> [&'static str; 2] {
        match self {
            Platform::MacOs => ["macosx", ""],
            Platform::Ios => ["iphoneos", "iphonesimulator"],
            Platform::WatchOs => ["watchos", "watchsimulator"],
            Platform::TvOs => ["appletvos", "appletvsimulator"],
            Platform::VisionOs => ["xros", "xrsimulator"],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    /// A platform of the selected Xcode.
    Platform(Platform),
    /// A runtime no SDK of the selected Xcode uses.
    Runtime(Platform),
    MetalToolchain,
}

#[derive(Clone, Debug, PartialEq)]
pub enum State {
    /// Part of Xcode.
    BuiltIn,
    Installed,
    Missing,
    /// The tool that knows failed.
    Unknown(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Component {
    pub kind: Kind,
    pub name: String,
    pub state: State,
    pub build: String,
    /// The runtime of simctl or the identifier of the toolchain.
    pub identifier: String,
    /// What `simctl runtime delete` takes.
    pub image: String,
    pub path: Option<PathBuf>,
    pub size: Option<u64>,
    /// Milliseconds since 1970.
    pub last_used: Option<i64>,
    pub deletable: bool,
}

impl Component {
    fn new(kind: Kind, name: String, state: State) -> Self {
        Component { kind, name, state, build: String::new(), identifier: String::new(), image: String::new(), path: None, size: None, last_used: None, deletable: false }
    }

    /// Names the row while the list around it loads again.
    pub fn id(&self) -> String {
        match self.kind {
            Kind::Platform(platform) => platform.name().to_owned(),
            Kind::Runtime(_) => self.image.clone(),
            Kind::MetalToolchain => METAL.to_owned(),
        }
    }

    /// The call that downloads it; the platform comes in the version of the selected Xcode.
    pub fn get(&self, developer_dir: &str) -> Option<Call> {
        let args = match self.kind {
            _ if self.state != State::Missing => return None,
            Kind::Platform(platform) => ["-downloadPlatform", platform.name()],
            Kind::MetalToolchain => ["-downloadComponent", METAL],
            Kind::Runtime(_) => return None,
        };
        Some(Call::new(XCODEBUILD, args).developer(Developer::Folder(developer_dir.to_owned())).unlimited())
    }

    pub fn delete(&self, developer_dir: &str) -> Option<Call> {
        if !self.deletable {
            return None;
        }
        let call = match self.kind {
            Kind::Platform(_) | Kind::Runtime(_) => Call::new("/usr/bin/xcrun", ["simctl", "runtime", "delete", &self.image]),
            Kind::MetalToolchain => Call::new(XCODEBUILD, ["-deleteComponent", METAL, "-buildVersion", &self.build]),
        };
        Some(call.developer(Developer::Folder(developer_dir.to_owned())).unlimited())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Components {
    pub xcode: Xcode,
    pub platforms: Vec<Component>,
    pub metal: Component,
    pub others: Vec<Component>,
}

impl Components {
    /// `chosen` is the developer folder of the app's own Xcode choice.
    pub fn load(tools: &dyn Tools, chosen: Option<&str>) -> Result<Components, Problem> {
        let developer_dir = match chosen {
            Some(chosen) => chosen.to_owned(),
            None => selected_developer_dir(tools, Developer::Inherited).map_err(|_| Problem::NoXcode)?,
        };
        let app = application_of(&developer_dir).ok_or(Problem::NoXcode)?;
        let xcode = Xcode::read(tools, &app)?;
        let run = |program, args: &[&str]| tools.run(&Call::new(program, args.iter().copied()).developer(Developer::Folder(developer_dir.clone())));
        let simctl = |args: &[&str]| run("/usr/bin/xcrun", &[&["simctl", "runtime"], args].concat());
        // Each takes up to a second to start.
        let (sdks, runtimes, matches, metal) = std::thread::scope(|scope| {
            let sdks = scope.spawn(|| run(XCODEBUILD, &["-showsdks", "-json"]));
            let runtimes = scope.spawn(|| simctl(&["list", "-j"]));
            let matches = scope.spawn(|| simctl(&["match", "list", "-j"]));
            let metal = run(XCODEBUILD, &["-showComponent", METAL, "-json"]);
            let join = |thread: std::thread::ScopedJoinHandle<'_, Result<String, String>>| thread.join().unwrap_or_else(|_| Err("The tool stopped.".into()));
            (join(sdks), join(runtimes), join(matches), metal)
        });
        // An older simctl has no `match`: the versions then tell.
        let matches = matches.and_then(|text| json(&text)).unwrap_or_default();
        let (platforms, others) = platforms(&json(&sdks?)?, &json(&runtimes?)?, &matches);
        let mut metal = metal_toolchain(metal, &xcode);
        if let (State::Installed, Some(path)) = (&metal.state, &metal.path) {
            // Kilobytes, then the path.
            let size = tools.run(&Call::new("/usr/bin/du", ["-sk", &path.to_string_lossy()]));
            metal.size = size.ok().and_then(|size| size.split_whitespace().next()?.parse::<u64>().ok()).map(|kilobytes| kilobytes * 1024);
        }
        Ok(Components { xcode, platforms, metal, others })
    }

    pub fn all(&self) -> impl Iterator<Item = &Component> {
        self.platforms.iter().chain([&self.metal]).chain(&self.others)
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

/// The platforms of the SDKs, each with the runtime its simulators use, and the runtimes that are left.
fn platforms(sdks: &Value, runtimes: &Value, matches: &Value) -> (Vec<Component>, Vec<Component>) {
    let mut left: Vec<&Value> = runtimes.as_object().into_iter().flatten().map(|(_, runtime)| runtime).collect();
    let mut platforms = Vec::new();
    for platform in Platform::ALL {
        let [device, _] = platform.identifiers();
        let Some(sdk) = sdks.as_array().into_iter().flatten().find(|sdk| text(sdk, "platform") == device) else { continue };
        let version = text(sdk, "sdkVersion");
        let name = format!("{} {version}", platform.name());
        if platform == Platform::MacOs {
            let path = Some(PathBuf::from(text(sdk, "sdkPath"))).filter(|path| !path.as_os_str().is_empty());
            platforms.push(Component { build: text(sdk, "productBuildVersion").into(), identifier: text(sdk, "canonicalName").into(), path, ..Component::new(Kind::Platform(platform), name, State::BuiltIn) });
            continue;
        }
        let chosen = matches[text(sdk, "canonicalName")]["chosenRuntimeBuild"].as_str();
        let used = left.iter().position(|runtime| is_runtime_of(runtime, platform) && chosen.map_or_else(|| text(runtime, "version") == version, |build| text(runtime, "build") == build));
        platforms.push(match used {
            Some(index) => runtime(Kind::Platform(platform), name, left.remove(index)),
            None => Component::new(Kind::Platform(platform), name, State::Missing),
        });
    }
    let mut others: Vec<Component> = left
        .into_iter()
        .filter_map(|other| {
            let platform = Platform::ALL.into_iter().find(|&platform| is_runtime_of(other, platform))?;
            Some(runtime(Kind::Runtime(platform), format!("{} {} Simulator", platform.name(), text(other, "version")), other))
        })
        .collect();
    others.sort_by(|a, b| crate::command_palette::locale_compare(&a.name, &b.name).then_with(|| a.build.cmp(&b.build)));
    (platforms, others)
}

fn is_runtime_of(runtime: &Value, platform: Platform) -> bool {
    let [_, simulator] = platform.identifiers();
    !simulator.is_empty() && text(runtime, "platformIdentifier").strip_prefix("com.apple.platform.") == Some(simulator)
}

fn runtime(kind: Kind, name: String, runtime: &Value) -> Component {
    let state = match text(runtime, "state") {
        "Ready" | "" => State::Installed,
        other => State::Unknown(other.to_owned()),
    };
    Component {
        build: text(runtime, "build").into(),
        identifier: text(runtime, "runtimeIdentifier").into(),
        image: text(runtime, "identifier").into(),
        path: runtime["path"].as_str().map(PathBuf::from),
        size: runtime["sizeBytes"].as_u64(),
        last_used: runtime["lastUsedAt"].as_str().and_then(|date| chrono::DateTime::parse_from_rfc3339(date).ok()).map(|date| date.timestamp_millis()),
        deletable: runtime["deletable"] == true,
        ..Component::new(kind, name, state)
    }
}

fn metal_toolchain(shown: Result<String, String>, xcode: &Xcode) -> Component {
    let component = |state| Component::new(Kind::MetalToolchain, "Metal Toolchain".into(), state);
    let shown = match shown.and_then(|shown| json(&shown)) {
        Ok(shown) => shown,
        Err(message) => return component(State::Unknown(error_line(&message).to_owned())),
    };
    if text(&shown, "status") != "installed" {
        return component(State::Missing);
    }
    let build = text(&shown, "buildVersion");
    // The toolchain names only its build, which is the one of the Xcode it came for.
    let version = if build == xcode.build { &xcode.version } else { build };
    Component {
        name: format!("Metal Toolchain {version}"),
        build: build.into(),
        identifier: text(&shown, "toolchainIdentifier").into(),
        path: shown["assetPath"].as_str().map(PathBuf::from),
        deletable: true,
        ..component(State::Installed)
    }
}

/// The share of a download's progress line: `Downloading iOS 27.3 Simulator (24C64): 12.5% (1.1 GB of 8.9 GB)`.
pub fn progress(line: &str) -> Option<f32> {
    let before = line.split_once('%')?.0.trim_end();
    let start = before.rfind(|c: char| !c.is_ascii_digit() && !matches!(c, '.' | ',')).map_or(0, |at| at + before[at..].chars().next().map_or(1, char::len_utf8));
    before[start..].replace(',', ".").parse().ok().filter(|share| (0. ..=100.).contains(share))
}
