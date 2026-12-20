//! The Push dialog's model: the commits a push would send, where, and the push itself, which only the dialog's button
//! asks for.

use crate::git_log;
pub use crate::git_log::actions::{PushTags, PushTarget as Target};

use super::{CommitSummary, GitCommand, GitError, Kind, RepoPath, Repository, refused};

/// The commits the dialog lists; a push still sends all of them.
const LISTED: usize = 500;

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
        let repository = git_log::Repository::open(self.git.clone())?;
        let refs = git_log::Refs::load(&repository)?;
        let branch = refs.branch.as_deref().and_then(|name| name.strip_prefix("refs/heads/")).ok_or_else(|| refused("HEAD is detached. Check out a branch to push it."))?.to_owned();
        let head = refs.head.ok_or_else(|| refused("The branch has no commits yet."))?.to_string();
        let configured = self.text(&GitCommand::query(["for-each-ref", "--format=%(push:remotename)%09%(push:remoteref)%09%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)", &format!("refs/heads/{branch}")]))?;
        let mut configured = configured.lines().next().unwrap_or_default().split('\t');
        let (push_remote, push_branch, upstream) = (configured.next().unwrap_or_default(), configured.next().unwrap_or_default(), configured.next().unwrap_or_default());
        let upstream_remote = configured.next().unwrap_or_default();
        let upstream_branch = configured.next().unwrap_or_default();
        let remotes = &refs.remotes;
        let target = target.or_else(|| {
            let remote = match push_remote {
                "" if remotes.iter().any(|name| name == upstream_remote) => upstream_remote.to_owned(),
                "" => remotes.iter().find(|name| *name == "origin").or(remotes.first())?.clone(),
                _ => push_remote.to_owned(),
            };
            // A different upstream name is a destination only when configured. The default "simple" refuses it.
            let destination = if push_branch.is_empty() && remote == upstream_remote && self.config(&["push.default"]).is_some_and(|mode| mode.eq_ignore_ascii_case("upstream")) {
                upstream_branch
            } else {
                push_branch
            };
            let name = destination.strip_prefix("refs/heads/").unwrap_or(&branch);
            Some((remote, name.to_owned()))
        });
        let target = target.map(|(remote, name)| repository.push_target(&refs, remote, name)).transpose()?;
        let (commits, more, missing) = match &target {
            Some(target) => {
                let mut commits = self.commits_to_send(&head, target)?;
                let more = commits.len() > LISTED;
                commits.truncate(LISTED);
                let missing = target.known.and_then(|known| self.text(&GitCommand::query(["rev-list", "--count", &known.to_string(), "--not", &head])).ok()?.parse().ok()).unwrap_or(0);
                (commits, more, missing)
            }
            None => (Vec::new(), false, 0),
        };
        Ok(Outgoing { has_upstream: !upstream.is_empty(), branch, head, remotes: refs.remotes, target, commits, more, missing })
    }

    fn resolve(&self, reference: &str) -> Option<String> {
        self.text(&GitCommand::query(["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")])).ok()
    }

    fn commits_to_send(&self, head: &str, target: &Target) -> Result<Vec<OutgoingCommit>, GitError> {
        let count = format!("--max-count={}", LISTED + 1);
        let mut command = GitCommand::query(["log", "-z", "--no-renames", "--diff-merges=first-parent", "--name-status", super::LOG_FORMAT, &count, head, "--not"]);
        command.args.push(match target.known {
            Some(known) => known.to_string(),
            None => format!("--remotes={}", target.remote),
        });
        self.run(&command).map(|output| super::parse_log(&output).into_iter().map(|(summary, files)| OutgoingCommit { summary, files }).collect())
    }

    /// Sends the branch while it is still the one the dialog showed.
    pub fn push(&self, request: &PushRequest) -> Result<(), GitError> {
        let source = format!("refs/heads/{}", request.branch);
        if self.text(&GitCommand::query(["symbolic-ref", "--quiet", "HEAD"])).ok().as_ref() != Some(&source) || self.resolve(&source).as_ref() != Some(&request.head) {
            return Err(refused("The branch has moved since its commits were shown. Check them and push again."));
        }
        let head = git_log::Oid::parse(&request.head).ok_or_else(|| refused("The branch has no commit to send."))?;
        git_log::Repository::open(self.git.clone())?.send_push(&request.target, head, request.set_upstream.then_some(request.branch.as_str()), request.force_with_lease, request.tags)
    }
}

impl GitError {
    /// The remote has commits the branch lacks.
    pub fn is_push_rejection(&self) -> bool {
        self.message.lines().any(|line| line.contains("[rejected]") && (line.contains("(non-fast-forward)") || line.contains("(fetch first)")))
    }
}
