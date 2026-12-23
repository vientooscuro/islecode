//! The steps of a turn in their order, and the groups the feed shows them in. In memory only, as the cards.
use super::agent_runtime::{Finished, Step, StepKind, StepOutcome};
use std::{
    ops::Range,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

/// Steps with one meaning for the reader. Neighbors of one family are one row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Family {
    Thought,
    Explore,
    Edit,
    Shell,
    Data,
    Host,
    Peer,
    Note,
}

impl Family {
    fn of(kind: StepKind) -> Self {
        match kind {
            StepKind::Thought => Self::Thought,
            StepKind::Read | StepKind::List | StepKind::Search => Self::Explore,
            StepKind::Edit | StepKind::Create => Self::Edit,
            StepKind::Shell => Self::Shell,
            StepKind::Data => Self::Data,
            StepKind::Host => Self::Host,
            StepKind::Peer => Self::Peer,
            StepKind::Note => Self::Note,
        }
    }

    pub(super) fn icon(self) -> &'static str {
        match self {
            Self::Thought => "thinking",
            Self::Explore => "search",
            Self::Edit => "edit",
            Self::Shell => "terminal",
            Self::Data => "database",
            Self::Host => "tools",
            Self::Peer => "comment-discussion",
            Self::Note => "info",
        }
    }
}

#[derive(Clone)]
pub(super) struct Entry {
    pub(super) step: Step,
    pub(super) took: Duration,
}

pub(super) struct Trail {
    /// Names the folds of this turn, whose place in the chat can change.
    pub(super) id: u64,
    pub(super) entries: Vec<Entry>,
    began: Instant,
    /// Where the step at work started: the end of the one before, or the request to the provider.
    mark: Instant,
    took: Option<Duration>,
    /// The size of the open thought, by the provider's own estimate.
    pub(super) thinking: u64,
}

impl Default for Trail {
    fn default() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let now = Instant::now();
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            entries: Vec::new(),
            began: now,
            mark: now,
            took: None,
            thinking: 0,
        }
    }
}

impl Trail {
    /// The same steps under an id of their own, for another place that folds them.
    pub(super) fn copy(&self) -> Self {
        Self {
            entries: self.entries.clone(),
            began: self.began,
            mark: self.mark,
            took: self.took,
            thinking: self.thinking,
            ..Default::default()
        }
    }

    fn open(&self) -> Option<&Step> {
        self.entries.last().map(|entry| &entry.step).filter(|step| step.outcome == StepOutcome::Running)
    }

    pub(super) fn thinks(&self) -> bool {
        self.open().is_some_and(|step| step.kind == StepKind::Thought)
    }

    /// Ends the open step. One that nobody reported on went well.
    pub(super) fn close(&mut self) {
        self.settle(Finished {
            outcome: StepOutcome::Done,
            ..Default::default()
        });
    }

    pub(super) fn settle(&mut self, end: Finished) {
        let now = Instant::now();
        if self.open().is_some() {
            let empty = self.thinks() && self.thinking == 0 && self.entries.last().is_some_and(|entry| entry.step.detail.trim().is_empty());
            if empty {
                self.entries.pop();
            } else if let Some(Entry { step, took }) = self.entries.last_mut() {
                *took = now - self.mark;
                step.outcome = end.outcome;
                if !end.note.is_empty() {
                    step.note = end.note;
                }
                if !end.output.is_empty() {
                    step.output = end.output;
                }
            }
        }
        self.thinking = 0;
        self.mark = now;
    }

    pub(super) fn push(&mut self, step: Step) {
        self.close();
        self.entries.push(Entry { step, took: Duration::ZERO });
    }

    pub(super) fn think(&mut self, text: &str, tokens: u64) {
        if !self.thinks() {
            // The wait for the provider counts as thinking: nothing else tells when a thought began.
            let mark = self.mark;
            let answering = self.open().is_some();
            self.push(Step::new(StepKind::Thought, ""));
            if !answering {
                self.mark = mark;
            }
        }
        self.thinking = self.thinking.saturating_add(tokens);
        let detail = &mut self.entries.last_mut().expect("the open thought").step.detail;
        // A new summary starts with its bold title.
        if text.starts_with("**") && !detail.is_empty() && !detail.ends_with('\n') {
            detail.push_str("\n\n");
        }
        detail.push_str(text);
    }

    pub(super) fn finish(&mut self) {
        self.close();
        self.took = Some(self.began.elapsed());
    }

    /// How long the turn takes or took. A turn read from the history has no steps and no time.
    pub(super) fn took(&self) -> Option<Duration> {
        self.took
    }

    pub(super) fn elapsed(&self) -> Duration {
        self.took.unwrap_or_else(|| self.began.elapsed())
    }

    /// Neighbors of one family. A failed or refused step stands in its group, marked there.
    pub(super) fn groups(&self) -> Vec<(Family, Range<usize>)> {
        let mut groups: Vec<(Family, Range<usize>)> = Vec::new();
        for (index, entry) in self.entries.iter().enumerate() {
            let family = Family::of(entry.step.kind);
            match groups.last_mut().filter(|(last, _)| *last == family) {
                Some((_, range)) => range.end = index + 1,
                None => groups.push((family, index..index + 1)),
            }
        }
        groups
    }

    pub(super) fn title(&self, family: Family, range: &Range<usize>) -> String {
        let entries = &self.entries[range.clone()];
        let step = &entries[0].step;
        let running = entries.last().is_some_and(|entry| entry.step.outcome == StepOutcome::Running);
        let one = entries.len() == 1;
        match family {
            Family::Thought if running => "Thinking".into(),
            Family::Thought => format!("Thought for {}", duration(entries.iter().map(|entry| entry.took).sum())),
            Family::Explore if one => match step.kind {
                StepKind::Read => format!("Read {}", file_name(&step.title)),
                StepKind::List => format!("Listed {}", step.title),
                _ => format!("Searched for {}", step.title),
            },
            Family::Explore => {
                let files = distinct(entries, |kind| kind == StepKind::Read);
                let looks = entries.iter().filter(|entry| entry.step.kind != StepKind::Read).count();
                match (files, looks) {
                    (0, looks) => format!("Searched {}", counted(looks, "Time")),
                    (files, 0) => format!("Read {}", counted(files, "File")),
                    (files, looks) => format!("Read {}, Searched {}", counted(files, "File"), counted(looks, "Time")),
                }
            }
            Family::Edit if one => format!("{} {}", if step.kind == StepKind::Create { "Created" } else { "Edited" }, file_name(&step.title)),
            Family::Edit => format!("Edited {}", counted(distinct(entries, |_| true), "File")),
            Family::Shell if one => format!("Ran {}", step.title),
            Family::Shell => format!("Ran {}", counted(entries.len(), "Command")),
            Family::Data if one => step.title.clone(),
            Family::Data => format!("Used the Database {}", counted(entries.len(), "Time")),
            Family::Host | Family::Peer | Family::Note if one => step.title.clone(),
            Family::Host => format!("Used the Editor {}", counted(entries.len(), "Time")),
            Family::Peer => "Worked With the Other Agent".into(),
            Family::Note => counted(entries.len(), "Note"),
        }
    }

    /// How often each family but thinking worked, in the order it first did, for a line with little room.
    pub(super) fn counts(&self) -> Vec<(Family, usize)> {
        let mut counts: Vec<(Family, usize)> = Vec::new();
        for family in self.entries.iter().map(|entry| Family::of(entry.step.kind)).filter(|family| *family != Family::Thought) {
            match counts.iter_mut().find(|(known, _)| *known == family) {
                Some((_, count)) => *count += 1,
                None => counts.push((family, 1)),
            }
        }
        counts
    }

    /// How many steps failed or were refused.
    pub(super) fn stopped(&self) -> usize {
        self.entries.iter().filter(|entry| matches!(entry.step.outcome, StepOutcome::Failed | StepOutcome::Denied)).count()
    }

    /// What a finished turn did, in one line: `Worked for 42 s · 3 Files Read · 1 Edited`.
    pub(super) fn summary(&self) -> String {
        let count = |kinds: &[StepKind]| self.entries.iter().filter(|entry| kinds.contains(&entry.step.kind)).count();
        let mut parts = vec![format!("Worked for {}", duration(self.elapsed()))];
        let mut add = |number: usize, one: &str, many: &str| match number {
            0 => {}
            1 => parts.push(format!("1 {one}")),
            number => parts.push(format!("{number} {many}")),
        };
        add(distinct(&self.entries, |kind| kind == StepKind::Read), "File Read", "Files Read");
        add(count(&[StepKind::List, StepKind::Search]), "Search", "Searches");
        add(distinct(&self.entries, |kind| matches!(kind, StepKind::Edit | StepKind::Create)), "File Edited", "Files Edited");
        add(count(&[StepKind::Shell]), "Command", "Commands");
        add(count(&[StepKind::Data]), "Database Step", "Database Steps");
        add(self.stopped(), "Not Done", "Not Done");
        parts.join(" · ")
    }

    /// Every step as text, for the clipboard.
    pub(super) fn text(&self) -> String {
        let mut text = String::new();
        for (family, range) in self.groups() {
            for index in range {
                let Step { note, detail, output, outcome, .. } = &self.entries[index].step;
                text.push_str(&self.title(family, &(index..index + 1)));
                for part in [note.as_str(), if *outcome == StepOutcome::Failed { "Failed" } else if *outcome == StepOutcome::Denied { "Denied" } else { "" }] {
                    if !part.is_empty() {
                        text.push_str(" · ");
                        text.push_str(part);
                    }
                }
                for part in [detail, output] {
                    if !part.trim().is_empty() {
                        text.push('\n');
                        text.push_str(part.trim_end());
                    }
                }
                text.push_str("\n\n");
            }
        }
        text.truncate(text.trim_end().len());
        text
    }
}

fn distinct(entries: &[Entry], wanted: impl Fn(StepKind) -> bool) -> usize {
    let done = |entry: &&Entry| wanted(entry.step.kind) && matches!(entry.step.outcome, StepOutcome::Running | StepOutcome::Done);
    let paths: std::collections::HashSet<_> = entries.iter().filter(done).map(|entry| entry.step.path.as_ref()).collect();
    paths.len()
}

fn counted(number: usize, one: &str) -> String {
    format!("{number} {one}{}", if number == 1 { "" } else { "s" })
}

pub(super) fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub(super) fn duration(time: Duration) -> String {
    match time.as_secs() {
        0 => "1 s".into(),
        seconds @ ..60 => format!("{seconds} s"),
        seconds => format!("{} min {} s", seconds / 60, seconds % 60),
    }
}

/// `18427` as `18.4K`.
pub(super) fn tokens(count: u64) -> String {
    match count {
        ..1000 => count.to_string(),
        ..10_000 => format!("{:.1}K", count as f64 / 1000.),
        ..1_000_000 => format!("{}K", count / 1000),
        _ => format!("{:.1}M", count as f64 / 1_000_000.),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(path: &str) -> Step {
        Step {
            path: Some(path.into()),
            ..Step::new(StepKind::Read, path)
        }
    }

    fn titles(trail: &Trail) -> Vec<String> {
        trail.groups().iter().map(|(family, range)| trail.title(*family, range)).collect()
    }

    #[test]
    fn neighbors_of_one_meaning_are_one_group() {
        let mut trail = Trail::default();
        trail.think("**Look**", 0);
        trail.think("**Then**", 0);
        for path in ["src/a.rs", "src/a.rs", "src/b.rs"] {
            trail.push(read(path));
        }
        trail.push(Step::new(StepKind::Search, "\"x\" in ."));
        trail.think("Now I know.", 10);
        trail.push(Step {
            path: Some("src/a.rs".into()),
            ..Step::new(StepKind::Edit, "src/a.rs")
        });
        trail.push(Step::new(StepKind::Shell, "cargo test"));
        trail.settle(Finished {
            outcome: StepOutcome::Failed,
            note: "Exit 1".into(),
            output: "boom".into(),
        });
        assert_eq!(trail.entries[0].step.detail, "**Look**\n\n**Then**");
        assert_eq!(
            titles(&trail),
            [
                "Thought for 1 s",
                "Read 2 Files, Searched 1 Time",
                "Thought for 1 s",
                "Edited a.rs",
                "Ran cargo test"
            ]
        );
        trail.finish();
        assert_eq!(trail.counts(), [(Family::Explore, 4), (Family::Edit, 1), (Family::Shell, 1)]);
        assert_eq!(trail.summary(), "Worked for 1 s · 2 Files Read · 1 Search · 1 File Edited · 1 Command · 1 Not Done");
        assert!(trail.text().ends_with("Ran cargo test · Exit 1 · Failed\nboom"));
    }

    #[test]
    fn a_thought_without_words_stays_only_when_it_was_counted() {
        let mut trail = Trail::default();
        trail.think("", 0);
        assert!(trail.thinks());
        trail.close();
        assert!(trail.entries.is_empty());
        trail.think("", 550);
        assert_eq!((trail.thinking, titles(&trail)), (550, vec!["Thinking".to_owned()]));
        trail.close();
        assert_eq!((trail.entries.len(), trail.thinking), (1, 0));
    }

    #[test]
    fn an_end_keeps_what_the_step_said_before() {
        let mut trail = Trail::default();
        trail.push(Step::new(StepKind::Edit, "a.rs").note("+3 −1"));
        trail.settle(Finished {
            outcome: StepOutcome::Done,
            ..Default::default()
        });
        assert_eq!(trail.entries[0].step.note, "+3 −1");
        trail.push(Step::new(StepKind::Edit, "b.rs").denied());
        trail.close();
        assert_eq!(trail.entries[1].step.outcome, StepOutcome::Denied);
    }

    #[test]
    fn sizes_and_times_are_short() {
        assert_eq!([0, 999, 1200, 18_427, 2_500_000].map(tokens), ["0", "999", "1.2K", "18K", "2.5M"]);
        assert_eq!([0, 500, 59_900, 61_000].map(|ms| duration(Duration::from_millis(ms))), ["1 s", "1 s", "59 s", "1 min 1 s"]);
    }
}
