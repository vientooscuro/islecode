//! The models a provider offers, with what the user reads to choose one.
use super::*;

/// How a provider places a model among its others.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::workbench) enum Generation {
    Latest,
    Previous,
    Legacy,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::workbench) struct Model {
    pub id: String,
    pub name: String,
    pub description: String,
    pub generation: Generation,
    /// The levels of reasoning it takes, from the least.
    pub efforts: Vec<String>,
    /// Cursor has a model ID for each level: those of `efforts`, in the same order. Empty elsewhere.
    pub variants: Vec<String>,
}

impl Model {
    pub fn holds(&self, id: &str) -> bool {
        self.id == id || self.variants.iter().any(|variant| variant == id)
    }

    /// The level that an ID of this model stands for.
    pub fn level(&self, id: &str) -> Option<&str> {
        let index = self.variants.iter().position(|variant| variant == id)?;
        self.efforts.get(index).map(String::as_str)
    }

    pub fn variant(&self, level: &str) -> Option<&str> {
        let index = self.efforts.iter().position(|effort| effort == level)?;
        self.variants.get(index).map(String::as_str)
    }
}

const CLAUDE_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

pub(in crate::workbench) fn valid_effort(effort: &str) -> bool {
    (1..=16).contains(&effort.len()) && effort.bytes().all(|b| b.is_ascii_lowercase())
}

/// The name people know a model by, from its ID alone.
pub(in crate::workbench) fn model_name(id: &str) -> String {
    let capital = |word: &str| {
        let mut letters = word.chars();
        letters.next().map(|first| first.to_ascii_uppercase().to_string() + letters.as_str()).unwrap_or_default()
    };
    if let Some(rest) = id.strip_prefix("gpt-") {
        return format!("GPT-{}", rest.split('-').map(capital).collect::<Vec<_>>().join("-"));
    }
    let (base, window) = match id.split_once('[') {
        Some((base, window)) => (base, format!(" ({})", window.trim_end_matches(']').to_ascii_uppercase())),
        None => (id, String::new()),
    };
    if matches!(base, "fable" | "opus" | "sonnet" | "haiku") {
        return capital(base) + &window;
    }
    let Some((family, version)) = base.strip_prefix("claude-").and_then(|rest| rest.split_once('-')) else {
        return id.to_owned();
    };
    // `claude-haiku-4-5-20251001`: a date is not a part of the version.
    let version: Vec<_> = version.split('-').take_while(|part| part.len() < 4 && part.bytes().all(|b| b.is_ascii_digit())).collect();
    if version.is_empty() || !family.bytes().all(|b| b.is_ascii_lowercase()) {
        return id.to_owned();
    }
    format!("{} {}{window}", capital(family), version.join("."))
}

fn claude() -> Vec<Model> {
    [
        ("fable", "The most capable model"),
        ("opus", "Complex work that takes many steps"),
        ("sonnet", "Everyday coding and questions"),
        ("haiku", "The fastest answers"),
    ]
    .map(|(id, description)| Model {
        id: id.into(),
        name: model_name(id),
        description: description.into(),
        generation: Generation::Latest,
        efforts: CLAUDE_EFFORTS.map(str::to_owned).into(),
        variants: Vec::new(),
    })
    .into()
}

fn codex(catalog: &Value) -> Vec<Model> {
    let text = |value: &Value, max: usize| -> String { value.as_str().unwrap_or_default().chars().filter(|c| !c.is_control()).take(max).collect() };
    let mut models: Vec<(u64, Model)> = Vec::new();
    for entry in catalog["models"].as_array().into_iter().flatten().filter(|entry| entry["visibility"] == "list") {
        let Some(id) = entry["slug"].as_str().filter(|id| valid_model(id)) else { continue };
        if models.iter().any(|(_, known)| known.id == id) {
            continue;
        }
        let name = text(&entry["display_name"], 60);
        let description = text(&entry["description"], 160);
        // The catalog has no field for this. Other words leave a model among the latest.
        let generation = match description.to_ascii_lowercase() {
            words if words.starts_with("legacy") => Generation::Legacy,
            words if words.starts_with("previous generation") => Generation::Previous,
            _ => Generation::Latest,
        };
        let efforts = entry["supported_reasoning_levels"].as_array().into_iter().flatten();
        let efforts = efforts.filter_map(|level| level["effort"].as_str()).filter(|effort| valid_effort(effort)).map(str::to_owned).collect();
        models.push((
            entry["priority"].as_u64().unwrap_or(u64::MAX),
            Model {
                name: if name.is_empty() { model_name(id) } else { name },
                id: id.to_owned(),
                description,
                generation,
                efforts,
                variants: Vec::new(),
            },
        ));
    }
    models.sort_by_key(|(priority, model)| (model.generation, *priority));
    models.into_iter().map(|(_, model)| model).collect()
}

pub(in crate::workbench) fn models(provider: Provider, cli: Cli) -> Result<Vec<Model>, String> {
    match provider {
        Provider::Claude => return Ok(claude()),
        Provider::Cursor => return cursor::models(&cli),
        Provider::Local => return local::models(&cli.servers),
        Provider::Codex => {}
    }
    // The CLI's bundled catalog avoids contacting the account or starting an app-server with user connectors.
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
    let scratch = Scratch::new(&format!("{:032x}", u128::from_ne_bytes(nonce)))?;
    let mut child = Running(
        cli_command(&provider.executable(&cli)?.0)
            .current_dir(&scratch.0)
            .args(["debug", "models", "--bundled"])
            .stdin(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?,
        false,
    );
    let output = child.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .spawn(move || {
            let mut bytes = Vec::new();
            let _ = tx.send(output.take(8 * 1024 * 1024).read_to_end(&mut bytes).map(|_| bytes));
        })
        .map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let bytes = rx
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Model catalog unavailable.")?
        .map_err(|e| e.to_string())?;
    while Instant::now() < deadline {
        if let Some(status) = child.0.try_wait().map_err(|e| e.to_string())? {
            child.1 = true;
            if !status.success() {
                break;
            }
            let catalog: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid model catalog.")?;
            let models = codex(&catalog);
            if !models.is_empty() {
                return Ok(models);
            }
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    Err("Model catalog unavailable. Use the CLI default or enter a model.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_ids_read_as_names() {
        for (id, name) in [
            ("claude-sonnet-5-6", "Sonnet 5.6"),
            ("claude-haiku-4-5-20251001", "Haiku 4.5"),
            ("sonnet[1m]", "Sonnet (1M)"),
            ("opus", "Opus"),
            ("gpt-6.2-sol", "GPT-6.2-Sol"),
            ("gpt-5.5", "GPT-5.5"),
            ("claude-3-5-sonnet-20241022", "claude-3-5-sonnet-20241022"),
            ("my/own-model", "my/own-model"),
        ] {
            assert_eq!(model_name(id), name);
        }
    }

    #[test]
    fn the_catalog_is_sorted_by_generation_and_drops_what_it_hides() {
        let model = |slug: &str, description: &str, priority: u64, visibility: &str| {
            json!({"slug":slug,"display_name":slug.to_uppercase(),"description":description,"priority":priority,"visibility":visibility,
                "supported_reasoning_levels":[{"effort":"low"},{"effort":"high"},{"effort":"--x"}]})
        };
        let models = codex(&json!({"models":[
            model("old", "Legacy model for coding.", 1, "list"),
            model("second", "Fast.", 3, "list"),
            model("--config", "Fast.", 0, "list"),
            model("hidden", "Fast.", 0, "hide"),
            model("before", "Previous generation model.", 0, "list"),
            model("first", "Our best.", 2, "list"),
            model("first", "Twice.", 9, "list"),
        ]}));
        assert_eq!(models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>(), ["first", "second", "before", "old"]);
        assert_eq!((models[0].name.as_str(), &models[0].efforts[..]), ("FIRST", &["low".to_owned(), "high".to_owned()][..]));
        assert!(!valid_effort("") && !valid_effort("high\"") && valid_effort("xhigh"));
    }
}
