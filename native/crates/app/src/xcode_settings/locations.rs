//! Where Xcode keeps its files, from Xcode's own preferences, and the Xcode of the command line.
//!
//! Xcode has no tool for these preferences. The keys and the values are the ones `IDELocationsSettingsHelper` of IDEKit
//! writes and IDEFoundation, which xcodebuild runs on, reads (Xcode 27.3).

use std::path::{Path, PathBuf};


use super::{Call, Developer, Problem, Tools, Xcode, application_of, selected_developer_dir};

/// The domain also holds accounts: read single keys, never all of it.
const DOMAIN: &str = "com.apple.dt.Xcode";
const DEFAULTS: &str = "/usr/bin/defaults";
const CACHE_LIMIT: &str = "IDECustomCompilationCacheSize";
const BUILD_STYLE: &str = "IDEBuildLocationStyle";
const SHARED_FOLDER: &str = "IDESharedBuildFolderName";
const PATH_VALUES: &str = "IDEApplicationwideBuildSettings";
const PATH_NAMES: &str = "IDESourceTreeDisplayNames";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Location {
    DerivedData,
    Archives,
    CompilationCache,
}

impl Location {
    pub fn title(self) -> &'static str {
        match self {
            Location::DerivedData => "Derived Data",
            Location::Archives => "Archives",
            Location::CompilationCache => "Compilation Cache",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Location::DerivedData => "IDECustomDerivedDataLocation",
            Location::Archives => "IDECustomDistributionArchivesLocation",
            Location::CompilationCache => "IDECustomCompilationCacheLocation",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub kind: PlaceKind,
    pub path: String,
    /// Finder can show it.
    pub exists: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PlaceKind {
    Default,
    Custom,
    /// A path from each workspace's folder, which only Derived Data can have.
    Relative,
}

impl PlaceKind {
    pub fn label(self) -> &'static str {
        match self {
            PlaceKind::Default => "Default",
            PlaceKind::Custom => "Custom",
            PlaceKind::Relative => "Relative",
        }
    }
}

impl Place {
    /// An empty value counts as none, as Xcode reads it.
    fn new(value: Option<String>, default: impl FnOnce() -> PathBuf) -> Place {
        let (kind, path) = match value.filter(|value| !value.is_empty()) {
            None => (PlaceKind::Default, default().to_string_lossy().into_owned()),
            // `$(NAME)/...` starts in a custom path.
            Some(path) if path.starts_with('/') || path.contains("$(") => (PlaceKind::Custom, path),
            Some(path) => (PlaceKind::Relative, path),
        };
        Place { exists: path.starts_with('/') && Path::new(&path).exists(), kind, path }
    }
}

/// Where a build puts its products inside the derived data.
#[derive(Clone, Debug, PartialEq)]
pub enum BuildLocation {
    Unique,
    Shared(String),
    /// Paths of Xcode's Custom choice, which only Xcode changes.
    Custom,
    Legacy,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CustomPath {
    pub name: String,
    pub display_name: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Locations {
    pub derived_data: Place,
    pub archives: Place,
    pub cache: Place,
    /// The most gigabytes the compilation cache takes; without it Xcode follows the free space of the disk.
    pub cache_limit: Option<u64>,
    pub build: BuildLocation,
    /// The developer folder of xcode-select.
    pub selected: Option<String>,
    pub xcodes: Vec<Xcode>,
    pub paths: Vec<CustomPath>,
}

impl Locations {
    /// `chosen` is the developer folder of the app's own Xcode choice, which can be outside the usual folders.
    pub fn load(tools: &dyn Tools, home: &Path, chosen: Option<&str>) -> Result<Locations, Problem> {
        let selected = selected_developer_dir(tools, Developer::Selected).ok();
        let mut apps = tools.applications();
        for app in [selected.as_deref(), chosen].into_iter().flatten().filter_map(application_of) {
            if !apps.contains(&app) {
                apps.push(app);
            }
        }
        if apps.is_empty() {
            return Err(Problem::NoXcode);
        }
        let mut xcodes = apps.iter().map(|app| Xcode::read(tools, app)).collect::<Result<Vec<_>, _>>()?;
        xcodes.sort_by(|a, b| version_order(&b.version).cmp(&version_order(&a.version)).then_with(|| a.app.cmp(&b.app)));
        let developer = home.join("Library/Developer/Xcode");
        let derived_data = Place::new(string(tools, Location::DerivedData.key())?, || developer.join("DerivedData"));
        let cache_root = match derived_data.kind {
            PlaceKind::Relative => developer.join("DerivedData"),
            _ => PathBuf::from(&derived_data.path),
        };
        let build = match string(tools, BUILD_STYLE)?.as_deref() {
            Some("Shared") => BuildLocation::Shared(string(tools, SHARED_FOLDER)?.unwrap_or_default()),
            Some("Custom") => BuildLocation::Custom,
            Some("DeterminedByTargets") => BuildLocation::Legacy,
            _ => BuildLocation::Unique,
        };
        let (values, names) = (dictionary(tools, PATH_VALUES)?, dictionary(tools, PATH_NAMES)?);
        let paths = values.iter().map(|(name, path)| {
            let display_name = names.iter().find(|(key, _)| key == name).map_or(name, |(_, display_name)| display_name);
            CustomPath { name: name.clone(), display_name: display_name.clone(), path: path.clone() }
        });
        Ok(Locations {
            archives: Place::new(string(tools, Location::Archives.key())?, || developer.join("Archives")),
            cache: Place::new(string(tools, Location::CompilationCache.key())?, || cache_root.join("CompilationCache.noindex")),
            cache_limit: string(tools, CACHE_LIMIT)?.and_then(|limit| limit.trim().parse().ok()).filter(|&limit| limit > 0),
            build,
            selected,
            xcodes,
            paths: paths.collect(),
            derived_data,
        })
    }

    pub fn place(&self, location: Location) -> &Place {
        match location {
            Location::DerivedData => &self.derived_data,
            Location::Archives => &self.archives,
            Location::CompilationCache => &self.cache,
        }
    }

    /// The Xcode of xcode-select; none while it is the Command Line Tools.
    pub fn selected_xcode(&self) -> Option<&Xcode> {
        let app = application_of(self.selected.as_deref()?)?;
        self.xcodes.iter().find(|xcode| xcode.app == app)
    }
}

/// The folder of Derived Data or the archives when Finder can show it. A path from each workspace's folder has none.
pub fn existing_folder(tools: &dyn Tools, home: &Path, location: Location) -> Option<PathBuf> {
    let default = home.join("Library/Developer/Xcode").join(match location {
        Location::DerivedData => "DerivedData",
        Location::Archives => "Archives",
        Location::CompilationCache => "DerivedData/CompilationCache.noindex",
    });
    let place = Place::new(string(tools, location.key()).ok()?, || default);
    place.exists.then(|| place.path.into())
}

fn version_order(version: &str) -> Vec<u32> {
    version.split('.').map(|part| part.parse().unwrap_or(0)).collect()
}

/// `defaults` fails for a key that is not set.
fn read(tools: &dyn Tools, key: &str) -> Result<Option<String>, String> {
    match tools.run(&Call::new(DEFAULTS, ["read", DOMAIN, key])) {
        Ok(value) => Ok(Some(value)),
        Err(message) if is_missing_key(&message) => Ok(None),
        Err(message) => Err(message),
    }
}

/// The key, or the whole domain of an Xcode that never ran.
pub fn is_missing_key(message: &str) -> bool {
    message.contains("Could not find key") || message.contains("does not exist")
}

fn string(tools: &dyn Tools, key: &str) -> Result<Option<String>, String> {
    Ok(read(tools, key)?.map(|value| value.trim_end_matches('\n').to_owned()))
}

/// The strings of a dictionary by name.
fn dictionary(tools: &dyn Tools, key: &str) -> Result<Vec<(String, String)>, String> {
    let Some(text) = read(tools, key)? else { return Ok(Vec::new()) };
    let mut entries = old_dictionary(&text).ok_or_else(|| format!("The preference {key} could not be read."))?;
    entries.sort();
    Ok(entries)
}

/// The strings of a dictionary in the old property list format, which `defaults read` prints and plutil of macOS 26 rejects.
pub fn old_dictionary(text: &str) -> Option<Vec<(String, String)>> {
    let mut rest = text.trim().strip_prefix('{')?;
    let mut entries = Vec::new();
    loop {
        rest = rest.trim_start();
        if let Some(end) = rest.strip_prefix('}') {
            return end.trim().is_empty().then_some(entries);
        }
        let name = old_string(&mut rest)?;
        rest = rest.trim_start().strip_prefix('=')?.trim_start();
        if rest.starts_with(['{', '(', '<']) {
            skip_old_value(&mut rest)?;
        } else {
            entries.push((name, old_string(&mut rest)?));
        }
        rest = rest.trim_start().strip_prefix(';')?;
    }
}

/// A bare word or a quoted string. Characters outside ASCII are UTF-16 units: `\U041a`, or `\\U041a` from older systems.
fn old_string(rest: &mut &str) -> Option<String> {
    let Some(mut left) = rest.strip_prefix('"') else {
        let end = rest.find(|c: char| c.is_whitespace() || "=;,(){}<>\"".contains(c))?;
        let (word, tail) = rest.split_at(end);
        *rest = tail;
        return (!word.is_empty()).then(|| word.into());
    };
    let unit = |text: &str| u16::from_str_radix(text.strip_prefix("\\\\U").or_else(|| text.strip_prefix("\\U"))?.get(..4)?, 16).ok();
    let mut value = String::new();
    loop {
        let mut units = Vec::new();
        while let Some(code) = unit(left) {
            units.push(code);
            left = &left[left.find('U')? + 5..];
        }
        value.push_str(&String::from_utf16_lossy(&units));
        let mut chars = left.chars();
        match chars.next()? {
            '"' => {
                *rest = chars.as_str();
                return Some(value);
            }
            '\\' => value.push(match chars.next()? {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                other => other,
            }),
            other => value.push(other),
        }
        left = chars.as_str();
    }
}

fn skip_old_value(rest: &mut &str) -> Option<()> {
    let mut depth = 0;
    loop {
        match rest.chars().next()? {
            '"' => drop(old_string(rest)?),
            open @ ('{' | '(' | '<' | '}' | ')' | '>') => {
                depth += if "{(<".contains(open) { 1 } else { -1 };
                *rest = &rest[1..];
                if depth == 0 {
                    return Some(());
                }
            }
            other => *rest = &rest[other.len_utf8()..],
        }
    }
}

fn write(key: &str, value: &str) -> Call {
    Call::new(DEFAULTS, ["write", DOMAIN, key, "-string", value])
}

fn delete(key: &str) -> Call {
    Call::new(DEFAULTS, ["delete", DOMAIN, key])
}

/// Moves a location, or gives it back to Xcode's default.
pub fn set_place(location: Location, path: Option<&Path>) -> Call {
    path.map_or_else(|| delete(location.key()), |path| write(location.key(), &path.to_string_lossy()))
}

pub fn set_cache_limit(gigabytes: Option<u64>) -> Call {
    gigabytes.map_or_else(|| delete(CACHE_LIMIT), |limit| write(CACHE_LIMIT, &limit.to_string()))
}

/// The calls for a build location; Custom is Xcode's to set.
pub fn set_build(build: &BuildLocation) -> Vec<Call> {
    match build {
        BuildLocation::Unique => vec![write(BUILD_STYLE, "Unique")],
        BuildLocation::Shared(folder) => vec![write(SHARED_FOLDER, folder), write(BUILD_STYLE, "Shared")],
        BuildLocation::Legacy => vec![write(BUILD_STYLE, "DeterminedByTargets")],
        BuildLocation::Custom => Vec::new(),
    }
}

/// A build setting's name: Xcode uses a custom path as `$(NAME)`.
pub fn is_path_name(name: &str) -> bool {
    !name.starts_with(|first: char| first.is_ascii_digit()) && !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

pub fn add_path(name: &str, path: &Path) -> Vec<Call> {
    [(PATH_VALUES, &*path.to_string_lossy()), (PATH_NAMES, name)].into_iter().map(|(key, value)| Call::new(DEFAULTS, ["write", DOMAIN, key, "-dict-add", name, "-string", value])).collect()
}

/// `defaults` cannot take one entry out, so the others are written again.
pub fn remove_path(paths: &[CustomPath], name: &str) -> Vec<Call> {
    let left: Vec<&CustomPath> = paths.iter().filter(|path| path.name != name).collect();
    if left.is_empty() {
        return vec![delete(PATH_VALUES), delete(PATH_NAMES)];
    }
    let rewrite = |key: &str, value: fn(&CustomPath) -> &String| {
        let entries = left.iter().flat_map(|path| [path.name.clone(), "-string".into(), value(path).clone()]);
        Call::new(DEFAULTS, ["write", DOMAIN, key, "-dict"].map(String::from).into_iter().chain(entries))
    };
    vec![rewrite(PATH_VALUES, |path| &path.path), rewrite(PATH_NAMES, |path| &path.display_name)]
}

/// `xcode-select --switch` behind the system's own prompt for an administrator. The path is an argument of the script
/// and `quoted form of` quotes it for the shell, so no character of it is code.
pub fn switch_tools(developer_dir: &str) -> Call {
    let script = as_shell_script("/usr/bin/xcode-select --switch", " with administrator privileges");
    Call::new("/usr/bin/osascript", script.iter().flat_map(|line| ["-e", line]).chain(["--", developer_dir])).unlimited()
}

pub(super) fn as_shell_script(command: &str, privileges: &str) -> [String; 3] {
    ["on run argv".into(), format!("do shell script \"{command} \" & quoted form of (item 1 of argv){privileges}"), "end run".into()]
}

/// The person closed the administrator prompt.
pub fn is_user_cancel(message: &str) -> bool {
    message.contains("(-128)")
}
