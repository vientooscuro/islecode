//! A picture of the simulator, for an agent or for the message field.
use super::super::media::decode;
use super::*;
use crate::git_command::run_to_end;
use std::{io::Read, process::Command};

const LIMIT: Duration = Duration::from_secs(20);
const MAX_BYTES: u64 = 12 * 1024 * 1024;
const MAX_IMAGES: usize = 4;
const NONE: &str = "No simulator that runs is chosen as the destination. The user has to run the app in the simulator first.";

/// The folder of one picture. Nobody else can read it, and it goes with the picture.
struct Private(PathBuf);

impl Private {
    fn new() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("islecode-picture-{}", new_key()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).map_err(|error| error.to_string())?;
        Ok(Self(path))
    }
}

impl Drop for Private {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn shoot(xcrun: &Path, udid: &str) -> Result<agent_runtime::ImageAttachment, String> {
    let folder = Private::new()?;
    let file = folder.0.join("screen.png");
    let mut command = Command::new(xcrun);
    command.args(["simctl", "io", udid, "screenshot", "--type=png"]).arg(&file);
    run_to_end(command, "simctl", Vec::new(), Some(LIMIT), 64 * 1024).map_err(|error| format!("The simulator gave no picture: {}", one_line(&error.message, 300)))?;
    let mut bytes = Vec::new();
    let read = std::fs::File::open(&file).and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes));
    read.map_err(|_| "The simulator gave no picture.")?;
    decode(bytes).map_err(str::to_owned)
}

async fn chosen(state: impl Future<Output = Result<Value, String>>) -> Result<Simulator, String> {
    Xcode::parse(&state.await?).simulator.filter(|simulator| simulator.booted).ok_or_else(|| NONE.into())
}

pub(super) async fn plan(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller) -> Result<HostReply, String> {
    let state = wb.update(cx, |wb, cx| wb.ask_xcode_extension(json!({ "type": "state" }), STATE_LIMIT, cx)).map_err(|_| GONE)?;
    let simulator = chosen(state).await?;
    let agent = wb.update(cx, |wb, _| caller.agent(wb)).ok().flatten().ok_or(GONE)?;
    Ok(HostReply::ask(Question {
        title: format!("Send Pictures of {} to {agent}?", simulator.name),
        detail: "The whole screen of the simulator goes along, also what is private on it. A yes holds until this turn ends.".into(),
        grant: format!("picture {}", simulator.udid),
        plan: Plan::Simulator(simulator.udid),
    }))
}

pub(super) async fn run(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, udid: &str) -> Result<HostReply, String> {
    let worktree = wb.update(cx, |wb, _| Some(caller.session(wb)?.root.is_some())).ok().flatten().ok_or(GONE)?;
    let udid = udid.to_owned();
    let image = cx.background_spawn(async move { shoot(Path::new("/usr/bin/xcrun"), &udid) }).await?;
    let mut text = String::from("The picture goes along. It shows the app as it was last installed in the simulator.");
    text.push_str(match worktree {
        true => " A build in this worktree installs nothing, so your changes are not in the picture until the user applies them and runs the app.",
        false => " Changes since then are not in the picture until the user runs the app again.",
    });
    Ok(HostReply { text, images: vec![image], ..Default::default() })
}

impl Workbench {
    /// "Add Simulator Screenshot to Agent Chat": a picture for the message field, to compare with a design for one.
    pub(in crate::workbench::agent_chat) fn attach_simulator_screenshot(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if !cfg!(target_os = "macos") || !self.workspace_trust.is_trusted() || !self.has_xcode_project() {
            return Outcome::error("Open a trusted Xcode project and run its app in the simulator first.");
        }
        let state = self.ask_xcode_extension(json!({ "type": "state" }), STATE_LIMIT, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let picture = match chosen(state).await {
                Ok(Simulator { udid, name, .. }) => cx.background_spawn(async move { shoot(Path::new("/usr/bin/xcrun"), &udid) }).await.map(|image| (name, image)),
                Err(error) => Err(error),
            };
            let _ = wb.update_in(cx, |wb, window, cx| {
                if let Err(error) = picture.and_then(|(name, image)| wb.attach_screenshot(&name, image, window, cx)) {
                    wb.notify_error(error);
                    cx.notify();
                }
            });
        })
        .detach();
        Outcome::done()
    }

    pub(super) fn attach_screenshot(&mut self, name: &str, image: agent_runtime::ImageAttachment, window: &mut Window, cx: &mut Context<Self>) -> Result<(), String> {
        let session = self.agent_chat.active();
        if session.available() && session.attachments.iter().filter(|item| item.image.is_some()).count() >= MAX_IMAGES {
            return Err("Attach at most four images per message.".into());
        }
        let text = format!("[{} · {} bytes · picture of the simulator, attached to this message only]", image.format.mime_type(), image.bytes.len());
        let item = Handover { label: format!("Simulator · {name}"), text, draft: String::new(), roots: self.workspace_folders(), image: Some(image) };
        self.hand_to_agent(item, window, cx)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn a_picture_is_scaled_and_leaves_no_file() {
        let folder = Private::new().unwrap();
        let source = folder.0.join("source.png");
        image::DynamicImage::new_rgb8(1320, 2868).save(&source).unwrap();
        let tool = folder.0.join("xcrun");
        let script = |body: &str| {
            std::fs::write(&tool, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
        };
        // `simctl io <udid> screenshot --type=png <file>`
        script(&format!("[ \"$1 $2 $3 $4\" = 'simctl io UDID screenshot' ] || exit 9\necho \"$6\" > {0}/where\ncp {1} \"$6\"", folder.0.display(), source.display()));
        let picture = shoot(&tool, "UDID").unwrap();
        let decoded = image::load_from_memory(&picture.bytes).unwrap();
        assert_eq!(decoded.height(), 2048);
        let file = PathBuf::from(std::fs::read_to_string(folder.0.join("where")).unwrap().trim());
        assert!(!file.exists() && !file.parent().unwrap().exists());
        script("echo 'No devices are booted.' >&2; exit 149");
        assert_eq!(shoot(&tool, "UDID").err().unwrap(), "The simulator gave no picture: No devices are booted.");
    }
}
