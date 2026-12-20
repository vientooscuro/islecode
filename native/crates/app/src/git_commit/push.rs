//! The Push dialog's model: the commits a push would send, where, and the push itself, which only the dialog's button
//! asks for.

use super::{CommitSummary, GitCommand, GitError, Kind, RepoPath, Repository, refused};

/// The commits the dialog lists; a push still sends all of them.
const LISTED: usize = 500;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub remote: String,
    pub branch: String,
    /// The remote branch as last fetched, `None` when the push creates it. Force With Lease replaces this commit only.
    pub known: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutgoingCommit {
    pub summary: CommitSummary,
    pub files: Vec<(Kind, RepoPath)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outgoing {
    pub branch: String,
    /// The branch's commit the list ends with: the push sends this one or nothing.
    pub head: String,
    pub has_upstream: bool,
    pub remotes: Vec<String>,
    /// `None` without a remote.
    pub target: Option<Target>,
    pub commits: Vec<OutgoingCommit>,
    /// There are more commits than `commits` lists.
    pub more: bool,
    /// Commits of the known remote branch that the local one lacks: a plain push is refused.
    pub missing: usize,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PushTags {
    #[default]
    None,
    /// The annotated tags of the sent commits.
    Following,
    All,
}

#[derive(Clone, Debug)]
pub struct PushRequest {
    pub branch: String,
    pub head: String,
    pub target: Target,
    pub tags: PushTags,
    pub set_upstream: bool,
    pub force_with_lease: bool,
}

impl Repository {
    /// What a push of the current branch sends to `target`, else to where git itself would push it, else to a branch
    /// of the same name on the first remote.
    pub fn outgoing(&self, target: Option<(String, String)>) -> Result<Outgoing, GitError> {
        let branch = self.text(&GitCommand::query(["symbolic-ref", "--quiet", "--short", "HEAD"])).map_err(|_| refused("HEAD is detached. Check out a branch to push it."))?;
        let reference = format!("refs/heads/{branch}");
        let head = self.resolve(&reference).ok_or_else(|| refused("The branch has no commits yet."))?;
        let configured = self.text(&GitCommand::query(["for-each-ref", "--format=%(push:remotename)%09%(push:remoteref)%09%(upstream)", &reference]))?;
        let mut configured = configured.lines().next().unwrap_or_default().split('\t');
        let (push_remote, push_branch, upstream) = (configured.next().unwrap_or_default(), configured.next().unwrap_or_default(), configured.next().unwrap_or_default());
        let remotes: Vec<String> = self.text(&GitCommand::query(["remote"]))?.lines().map(str::to_owned).collect();
        let target = target.or_else(|| {
            // Empty when `push.default` refuses, as for a branch that tracks another name.
            let remote = if push_remote.is_empty() { remotes.iter().find(|remote| *remote == "origin").or(remotes.first())?.clone() } else { push_remote.to_owned() };
            let name = push_branch.strip_prefix("refs/heads/").unwrap_or(&branch);
            Some((remote, name.to_owned()))
        });
        let target = target.map(|(remote, name)| Target { known: self.resolve(&format!("refs/remotes/{remote}/{name}")), remote, branch: name });
        let (commits, more, missing) = match &target {
            Some(target) => {
                let mut commits = self.commits_to_send(&head, target)?;
                let more = commits.len() > LISTED;
                commits.truncate(LISTED);
                let missing = target.known.as_ref().and_then(|known| self.text(&GitCommand::query(["rev-list", "--count", known, "--not", &head])).ok()?.parse().ok()).unwrap_or(0);
                (commits, more, missing)
            }
            None => (Vec::new(), false, 0),
        };
        Ok(Outgoing { has_upstream: !upstream.is_empty(), branch, head, remotes, target, commits, more, missing })
    }

    fn resolve(&self, reference: &str) -> Option<String> {
        self.text(&GitCommand::query(["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")])).ok()
    }

    fn commits_to_send(&self, head: &str, target: &Target) -> Result<Vec<OutgoingCommit>, GitError> {
        let count = format!("--max-count={}", LISTED + 1);
        let mut command = GitCommand::query(["log", "-z", "--no-renames", "--diff-merges=first-parent", "--name-status", "--format=%x01%H%x00%s%x00%an%x00%at%x00", &count, head, "--not"]);
        command.args.push(match &target.known {
            Some(known) => known.clone(),
            None => format!("--remotes={}", target.remote),
        });
        self.run(&command).map(|output| parse_outgoing(&output))
    }

    /// Sends the branch. The only place that pushes.
    pub fn push(&self, request: &PushRequest) -> Result<(), GitError> {
        let source = format!("refs/heads/{}", request.branch);
        if self.resolve(&source).as_ref() != Some(&request.head) {
            return Err(refused("The branch has moved since its commits were shown. Check them and push again."));
        }
        let destination = format!("refs/heads/{}", request.target.branch);
        let mut command = GitCommand::new(["push"]);
        if request.force_with_lease {
            command.args.push(format!("--force-with-lease={destination}:{}", request.target.known.as_deref().unwrap_or_default()));
        }
        match request.tags {
            PushTags::None => command.args.push("--no-follow-tags".to_owned()),
            PushTags::Following => command.args.push("--follow-tags".to_owned()),
            PushTags::All => command.args.push("--tags".to_owned()),
        }
        command.args.extend(request.set_upstream.then(|| "--set-upstream".to_owned()));
        command.args.extend(["--".to_owned(), request.target.remote.clone(), format!("{source}:{destination}")]);
        match self.run(&command) {
            // git moves the tracking branch once the remote has the commits: a hook's background program that holds
            // git's output open is no failure.
            Err(_) if request.target.known.as_ref() != Some(&request.head) && self.resolve(&format!("refs/remotes/{}/{}", request.target.remote, request.target.branch)).as_ref() == Some(&request.head) => Ok(()),
            result => result.map(drop),
        }
    }
}

impl GitError {
    /// The remote has commits the branch lacks.
    pub fn is_push_rejection(&self) -> bool {
        self.message.contains("[rejected]")
    }
}

fn parse_outgoing(output: &[u8]) -> Vec<OutgoingCommit> {
    let summaries = super::parse_history(output);
    let files = output.split(|byte| *byte == 1).filter(|commit| !commit.is_empty()).map(|commit| {
        let mut fields = commit.split(|byte| *byte == 0).skip(4).map(|field| field.strip_prefix(b"\n").unwrap_or(field)).filter(|field| !field.is_empty());
        let mut files = Vec::new();
        while let (Some(state), Some(path)) = (fields.next(), fields.next()) {
            let kind = match state[0] {
                b'A' => Kind::Added,
                b'D' => Kind::Deleted,
                _ => Kind::Modified,
            };
            files.push((kind, RepoPath::new(path)));
        }
        files
    });
    summaries.into_iter().zip(files).map(|(summary, files)| OutgoingCommit { summary: CommitSummary { path: None, ..summary }, files }).collect()
}
