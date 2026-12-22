//! A board in an editor tab: the cards of its file in a grid. The file is the only store, every edit writes it, and
//! an edit from outside is read back. Its queries run after the user saw them once on this computer.
use super::actions::Pick;
use super::board::{self, Board, Entry, Listed, MAX_CARDS};
use super::card::Card;
use super::card_view::{Command, Look};
use super::data::{Place, answer, resolve, resolve_all};
use super::query_view::{blocks, source_line, source_names};
use super::tab::measured;
use super::*;
use crate::notifications::{Notification, Severity};
use agent_runtime::{Query, Source};
use files::watcher::{Change, ChangeType};
use gpui::{Div, FontWeight, KeyDownEvent, MouseButton, Render, Role, Stateful};
use serde_json::json;
use std::{cell::Cell, rc::Rc};

/// The fingerprints of the queries the user approved in this workspace.
const APPROVED: &str = "islecode.agents.boards";
const MAX_APPROVED: usize = 2000;
const REVIEW: &str = "isle-agent-board-review";
const GRID: &str = "isle-agent-board";
const CARD: f32 = 272.;
const GAP: f32 = 12.;
const PAD: f32 = 16.;

fn columns(width: f32) -> usize {
    match width {
        ..700. => 1,
        700. ..1180. => 2,
        _ => 3,
    }
}

/// What the page shows instead of the cards.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Review {
    /// The queries nobody approved here, before the refresh of one card or of all.
    Approve(Option<u64>),
    Show(u64),
}

pub(super) struct OpenBoard {
    pub path: PathBuf,
    root: PathBuf,
    /// The file as last read or written.
    text: String,
    board: Result<Board, String>,
    /// One for each entry. A card whose query is refused has no sources.
    pub cards: Vec<Card>,
    unapproved: Vec<usize>,
    review: Option<Review>,
    notice: Option<String>,
    refreshing: bool,
    /// Asks about its databases once they can answer, and whether it then reads them.
    check: Option<bool>,
    /// The answers it still waits for.
    checking: usize,
    selected: usize,
    /// The keyboard moves here, so the selected card shows.
    keyed: bool,
    width: Rc<Cell<f32>>,
}

#[derive(Clone)]
struct DraggedCard {
    board: PathBuf,
    id: u64,
    title: SharedString,
    foreground: gpui::Rgba,
    background: gpui::Rgba,
}

impl Render for DraggedCard {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .max_w(px(260.))
            .px(px(10.))
            .py(px(5.))
            .truncate()
            .text_size(px(12.))
            .text_color(self.foreground)
            .bg(self.background)
            .opacity(0.9)
            .child(self.title.clone())
    }
}

fn unread(entry: &Entry) -> Card {
    match entry.query() {
        Ok((query, sources)) => Card::unread(query, sources),
        Err(reason) => {
            let show = agent_runtime::Presentation {
                title: entry.title(),
                ..Default::default()
            };
            let query = Query {
                text: String::new(),
                item: None,
                show,
                inputs: Vec::new(),
            };
            let mut card = Card::unread(Arc::new(query), Vec::new());
            card.problem = Some(reason);
            card
        }
    }
}

impl OpenBoard {
    fn entries(&self) -> &[Entry] {
        self.board.as_ref().map_or(&[], |board| &board.entries)
    }

    fn title(&self) -> String {
        match &self.board {
            Ok(board) => board.title.clone(),
            Err(_) => self.path.file_stem().unwrap_or_default().to_string_lossy().into_owned(),
        }
    }

    fn index(&self, id: u64) -> Option<usize> {
        self.cards.iter().position(|card| card.id == id)
    }

    /// Takes the file's new text. A card whose query did not change keeps its rows.
    fn take(&mut self, text: String, approved: &std::collections::HashSet<String>) {
        let mut before: Vec<_> = self.entries().to_vec().into_iter().zip(std::mem::take(&mut self.cards)).collect();
        self.board = Board::parse(&text);
        self.text = text;
        let mut cards = Vec::new();
        let mut rebuilt = false;
        for entry in self.entries() {
            let same = |known: &Entry| known.same_look(entry) && known.fingerprint() == entry.fingerprint();
            let kept = before.iter().position(|(known, _)| same(known)).map(|index| before.swap_remove(index).1);
            cards.push(match (kept, entry.query()) {
                (Some(mut card), Ok((query, _))) => {
                    card.query = query;
                    card
                }
                _ => {
                    rebuilt = true;
                    unread(entry)
                }
            });
        }
        self.cards = cards;
        if rebuilt {
            self.check = Some(self.check.unwrap_or(false));
        }
        self.selected = self.selected.min(self.cards.len().saturating_sub(1));
        self.review = None;
        self.judge(approved);
    }

    fn judge(&mut self, approved: &std::collections::HashSet<String>) {
        let cards = self.entries().iter().zip(&self.cards).enumerate();
        self.unapproved = cards
            .filter(|(_, (entry, card))| !card.sources.is_empty() && !approved.contains(&entry.fingerprint()))
            .map(|(index, _)| index)
            .collect();
        for (index, card) in self.cards.iter_mut().enumerate() {
            card.approved = !card.sources.is_empty() && !self.unapproved.contains(&index);
        }
    }

    fn pending(&self) -> bool {
        self.check.is_some() || self.checking > 0
    }

    /// The queries to ask about. One whose database does not exist here could be production, and cannot run anyway,
    /// so it waits for its connection.
    fn reviewable(&self) -> Vec<usize> {
        let known = |&&index: &&usize| self.pending() || self.cards[index].resolved;
        self.unapproved.iter().filter(known).copied().collect()
    }
}

impl AgentChat {
    fn board(&self, path: &Path) -> Option<&OpenBoard> {
        self.boards.iter().find(|board| board.path == path)
    }

    fn board_mut(&mut self, path: &Path) -> Option<&mut OpenBoard> {
        self.boards.iter_mut().find(|board| board.path == path)
    }
}

impl Workbench {
    fn approved_queries(&self) -> Vec<String> {
        let stored = self.workspace_storage.lock().unwrap().get(APPROVED).map(str::to_owned);
        stored.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    fn approve_queries(&mut self, fingerprints: Vec<String>) {
        let mut approved = self.approved_queries();
        approved.retain(|known| !fingerprints.contains(known));
        approved.extend(fingerprints);
        let surplus = approved.len().saturating_sub(MAX_APPROVED);
        approved.drain(..surplus);
        self.workspace_storage.lock().unwrap().set(APPROVED, json!(approved).to_string());
        let approved = approved.into_iter().collect();
        for board in &mut self.agent_chat.boards {
            board.judge(&approved);
        }
    }

    fn board_root(&self, path: &Path) -> Option<PathBuf> {
        self.workspace_folders().into_iter().find(|root| board::is_board(root, path))
    }

    /// Reads the board into its page. A file that cannot be read shows why.
    fn load_board(&mut self, path: &Path) -> bool {
        let Some(root) = self.board_root(path) else { return false };
        let approved = self.approved_queries().into_iter().collect();
        let text = board::read(&root, path);
        if self.agent_chat.board(path).is_none() {
            self.agent_chat.boards.push(OpenBoard {
                path: path.to_owned(),
                root,
                text: String::new(),
                board: Err(String::new()),
                cards: Vec::new(),
                unapproved: Vec::new(),
                review: None,
                notice: None,
                refreshing: false,
                check: Some(false),
                checking: 0,
                selected: 0,
                keyed: false,
                width: Default::default(),
            });
        }
        let Some(board) = self.agent_chat.board_mut(path) else { return false };
        match text {
            Ok(text) if text == board.text && board.board.is_ok() => (),
            Ok(text) => board.take(text, &approved),
            Err(error) => {
                board.text.clear();
                board.cards.clear();
                board.unapproved.clear();
                board.board = Err(error);
            }
        }
        true
    }

    /// Opens a file of the board folder as a board. False for any other file, and for one open as text.
    pub(in crate::workbench) fn open_board_file(&mut self, scheme: &str, path: &Path, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let board = scheme == BOARD_SCHEME || (scheme == "file" && self.editors.find("file", path).is_none());
        if !board || self.board_root(path).is_none() {
            return false;
        }
        self.open_board(path, window, cx);
        true
    }

    fn open_board(&mut self, path: &Path, window: &mut Window, cx: &mut Context<Self>) {
        let known = self.agent_chat.board(path).is_some();
        if !self.load_board(path) {
            return;
        }
        self.open_agent_page(BOARD_SCHEME, path, window, cx);
        if let Some(board) = self.agent_chat.board_mut(path).filter(|_| !known) {
            board.check = Some(true);
        }
    }

    pub(in crate::workbench) fn is_board_file(&self, path: &Path) -> bool {
        self.board_root(path).is_some()
    }

    pub(in crate::workbench) fn restored_board(&mut self, path: &Path) -> Option<crate::editor::TextDocument> {
        (path.is_file() && self.load_board(path)).then(|| self.agent_page_document(BOARD_SCHEME, path))
    }

    pub(super) fn agent_board_name(&self, path: &Path) -> String {
        self.agent_chat.board(path).map_or_else(|| "Board".into(), OpenBoard::title)
    }

    pub(in crate::workbench) fn agent_boards_changed(&mut self, changes: &[Change], cx: &mut Context<Self>) {
        let boards = || {
            changes
                .iter()
                .filter(|change| change.path.parent().is_some_and(|folder| folder.ends_with(board::FOLDER)))
        };
        if boards().next().is_none() {
            return;
        }
        for change in boards() {
            if self.agent_chat.board(&change.path).is_none() {
                continue;
            }
            // A save that replaces the file reads as a removal first.
            if change.kind != ChangeType::Deleted || !change.path.exists() {
                self.load_board(&change.path);
            }
        }
        self.list_agent_boards(cx);
        cx.notify();
    }

    pub(super) fn list_agent_boards(&mut self, cx: &mut Context<Self>) {
        let roots = self.workspace_folders();
        let listed = cx.background_spawn(async move { board::list(&roots) });
        cx.spawn(async move |wb, cx| {
            let listed = listed.await;
            let _ = wb.update(cx, |wb, cx| {
                if wb.agent_chat.listed != listed {
                    wb.agent_chat.listed = listed;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn open_listed_board(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(path) = self.agent_chat.listed.get(index).map(|listed| listed.path.clone()) {
            self.open_board(&path, window, cx);
        }
    }

    // Edits. Each one writes the file at once, so a board has no unsaved state.

    fn edit_board(&mut self, path: &Path, edit: impl FnOnce(&mut Board, &mut Vec<Card>), cx: &mut Context<Self>) {
        let approved = self.approved_queries().into_iter().collect();
        let Some(open) = self.agent_chat.board_mut(path) else { return };
        let Ok(board) = &open.board else { return };
        let mut board = board.clone();
        let mut cards = std::mem::take(&mut open.cards);
        edit(&mut board, &mut cards);
        open.cards = cards;
        let text = board.text();
        let written = board::write(&open.root, &open.path, Some(&open.text), &text);
        open.notice = None;
        match written {
            Ok(()) => {
                open.text = text;
                open.board = Ok(board);
                open.judge(&approved);
            }
            Err(error) => {
                // The page follows the file again, without the edit its cards already have.
                open.text.clear();
                open.cards.clear();
                open.notice = Some(error);
                self.load_board(path);
            }
        }
        self.list_agent_boards(cx);
        cx.notify();
    }

    fn board_of(&mut self, id: u64) -> Option<PathBuf> {
        match self.agent_card_mut(id)? {
            (Place::Board(path), _) => Some(path),
            _ => None,
        }
    }

    pub(super) fn rename_board_card(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some(path) = self.board_of(id) else { return };
        let title = self.agent_card_mut(id).map(|(_, card)| card.query.show.title.clone()).unwrap_or_default();
        self.agent_ask("Rename Card", &title, window, cx, move |wb, title, _, cx| {
            wb.edit_board(
                &path,
                |board, cards| {
                    let Some(index) = cards.iter().position(|card| card.id == id) else { return };
                    board.entries[index].rename(&title);
                    let mut query = (*cards[index].query).clone();
                    query.show.title = board.entries[index].title();
                    cards[index].query = Arc::new(query);
                },
                cx,
            );
        });
    }

    fn rename_board(&mut self, path: &Path, window: &mut Window, cx: &mut Context<Self>) {
        let Some(title) = self.agent_chat.board(path).filter(|board| board.board.is_ok()).map(OpenBoard::title) else {
            return;
        };
        let path = path.to_owned();
        self.agent_ask("Rename Board", &title, window, cx, move |wb, title, _, cx| {
            let title = super::card::one_line(&title, 80);
            wb.edit_board(&path, |board, _| board.title = title, cx);
        });
    }

    pub(super) fn remove_board_card(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(path) = self.board_of(id) else { return };
        self.edit_board(
            &path,
            |board, cards| {
                if let Some(index) = cards.iter().position(|card| card.id == id) {
                    cards.remove(index);
                    board.entries.remove(index);
                }
            },
            cx,
        );
    }

    pub(super) fn move_board_card(&mut self, id: u64, later: bool, cx: &mut Context<Self>) {
        let Some(path) = self.board_of(id) else { return };
        let Some(open) = self.agent_chat.board(&path) else { return };
        let Some(index) = open.index(id) else { return };
        let target = if later { index + 1 } else { index.wrapping_sub(1) };
        if target < open.cards.len() {
            self.place_board_card(&path, id, target, cx);
        }
    }

    fn place_board_card(&mut self, path: &Path, id: u64, target: usize, cx: &mut Context<Self>) {
        self.edit_board(
            path,
            |board, cards| {
                let Some(index) = cards.iter().position(|card| card.id == id).filter(|_| target < cards.len()) else {
                    return;
                };
                let card = cards.remove(index);
                cards.insert(target, card);
                let entry = board.entries.remove(index);
                board.entries.insert(target, entry);
            },
            cx,
        );
        if let Some(open) = self.agent_chat.board_mut(path) {
            open.selected = open.index(id).unwrap_or(0);
        }
    }

    // Pinning.

    fn board_choices(listed: Vec<Listed>) -> Vec<(String, String, Option<PathBuf>)> {
        let detail = |cards: usize| format!("{cards} {}", if cards == 1 { "card" } else { "cards" });
        listed.into_iter().map(|board| (board.title, detail(board.cards), Some(board.path))).collect()
    }

    fn pick_board(
        &mut self,
        title: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, Option<PathBuf>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let roots = self.workspace_folders();
        if roots.is_empty() {
            self.notify_error("Open a folder first. A board is a file of the project.");
            cx.notify();
            return;
        }
        let listed = cx.background_spawn(async move { board::list(&roots) });
        cx.spawn_in(window, async move |wb, cx| {
            let listed = listed.await;
            let _ = wb.update_in(cx, |wb, window, cx| {
                let pick = Pick {
                    title: title.into(),
                    placeholder: "Search boards",
                    loading: false,
                    decorate: |path: &Option<PathBuf>, item| item.icon = Some(if path.is_some() { "dashboard" } else { "add" }.into()),
                    section: |_| None,
                    anchor: None,
                    question: false,
                };
                let mut choices = Self::board_choices(listed);
                choices.push(("New Board...".into(), String::new(), None));
                wb.agent_pick_with(pick, choices, std::future::ready(Vec::new()), window, cx, accept);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn pick_agent_board(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pick_board("Open Board", window, cx, |wb, path, window, cx| match path {
            Some(path) => wb.open_board(&path, window, cx),
            None => wb.new_board(None, window, cx),
        });
    }

    pub(super) fn pin_agent_card(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some((_, card)) = self.agent_card_mut(id) else { return };
        let card = card.copy();
        if let Err(reason) = Entry::of(&card) {
            self.notify_error(reason);
            cx.notify();
            return;
        }
        self.pick_board("Pin to Board", window, cx, move |wb, path, window, cx| match path {
            Some(path) => wb.pin_to_board(&path, card, cx),
            None => wb.new_board(Some(card), window, cx),
        });
    }

    fn new_board(&mut self, card: Option<Card>, window: &mut Window, cx: &mut Context<Self>) {
        self.agent_ask("Name the Board", "", window, cx, move |wb, title, window, cx| {
            let Some(root) = wb.workspace_folders().into_iter().next() else { return };
            let path = board::new_path(&root, &title);
            let empty = Board {
                title: super::card::one_line(&title, 80),
                entries: Vec::new(),
            };
            if let Err(error) = board::write(&root, &path, None, &empty.text()) {
                wb.notify_error(format!("The board was not created: {error}"));
                return;
            }
            wb.open_board(&path, window, cx);
            if let Some(card) = card {
                wb.pin_to_board(&path, card, cx);
            }
            wb.list_agent_boards(cx);
        });
    }

    /// The board does not ask again about a query the user ran.
    fn pin_to_board(&mut self, path: &Path, card: Card, cx: &mut Context<Self>) {
        let entry = match Entry::of(&card) {
            Ok(entry) => entry,
            Err(reason) => return self.notify_error(reason),
        };
        let open = self.agent_chat.board(path).is_some();
        if !self.load_board(path) {
            return;
        }
        let state = self.agent_chat.board(path).map(|board| match &board.board {
            Ok(board) if board.entries.len() >= MAX_CARDS => Err(format!("{} holds {MAX_CARDS} cards already.", board.title)),
            Ok(board) => Ok(board.title.clone()),
            Err(error) => Err(error.clone()),
        });
        match state {
            Some(Ok(title)) => {
                // Only a query that ran here needs no question. Another keeps the answer it has.
                if card.ran {
                    self.approve_queries(vec![entry.fingerprint()]);
                }
                let name = card.query.show.title.clone();
                self.edit_board(
                    path,
                    |board, cards| {
                        board.entries.push(entry);
                        cards.push(card);
                    },
                    cx,
                );
                let failure = self.agent_chat.board_mut(path).and_then(|board| board.notice.take());
                match failure {
                    Some(error) => self.notify_error(error),
                    None => drop(self.notify(Notification::new(Severity::Info, format!("Pinned {name} to {title}.")))),
                }
            }
            Some(Err(error)) => self.notify_error(error),
            None => (),
        }
        if !open {
            self.release_agent_pages();
        }
        cx.notify();
    }

    // Reading.

    /// Asks which databases are connected. A board the user opened then reads its rows when its queries are approved,
    /// except those of production. One that came back with the window waits.
    fn check_board(&mut self, path: &Path, cx: &mut Context<Self>) {
        let Some(run) = self.agent_chat.board_mut(path).and_then(|board| board.check.take()) else {
            return;
        };
        if let Some(board) = self.agent_chat.board_mut(path) {
            board.checking += 1;
        }
        let sources = self.agent_sources(cx);
        let path = path.to_owned();
        cx.spawn(async move |wb, cx| {
            let sources = sources.await;
            let _ = wb.update(cx, |wb, cx| {
                let Some(board) = wb.agent_chat.board_mut(&path) else { return };
                board.checking = board.checking.saturating_sub(1);
                let mut ready = Vec::new();
                for card in board.cards.iter_mut().filter(|card| !card.sources.is_empty()) {
                    match resolve_all(&sources.connected, &card.sources) {
                        Ok(found) => {
                            card.sources = found;
                            card.missing = None;
                            card.resolved = true;
                            if card.approved && card.loaded().is_none() && !card.production() {
                                ready.push(card.id);
                            }
                        }
                        Err(missing) => {
                            card.missing = Some(missing);
                            card.resolved = true;
                            for source in &mut card.sources {
                                let known = resolve(&sources.connected, source).or_else(|| resolve(&sources.saved, source));
                                card.resolved &= known.is_some();
                                source.production = known.is_some_and(|known| known.production);
                            }
                        }
                    }
                }
                if run {
                    wb.read_board_cards(&path, ready, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn refresh_board(&mut self, path: &Path, only: Option<u64>, cx: &mut Context<Self>) {
        let available = self.databases_available();
        let trusted = self.workspace_trust.is_trusted();
        let Some(board) = self.agent_chat.board_mut(path) else { return };
        board.notice = None;
        if !trusted {
            board.notice = Some("Trust the workspace to run the queries of this board.".into());
        } else if !available {
            board.notice = Some("The Databases extension is not available.".into());
        } else {
            let asks = board.reviewable();
            let asks = only.map_or(!asks.is_empty(), |id| asks.iter().any(|&index| board.cards[index].id == id));
            if asks {
                board.review = Some(Review::Approve(only));
            } else {
                let wanted = |card: &&Card| only.is_none_or(|id| card.id == id);
                // A connection can have come since the last look.
                if board.cards.iter().filter(wanted).any(|card| !card.approved && !card.sources.is_empty()) {
                    board.check = Some(board.check.unwrap_or(false));
                }
                let ids = board.cards.iter().filter(wanted).filter(|card| card.approved).map(|card| card.id).collect();
                self.read_board_cards(path, ids, cx);
            }
        }
        cx.notify();
    }

    /// The databases answer side by side. The cards of one wait for each other, as its connection does.
    fn read_board_cards(&mut self, path: &Path, ids: Vec<u64>, cx: &mut Context<Self>) {
        let Some(board) = self.agent_chat.board_mut(path) else { return };
        let mut queues: Vec<(String, Vec<u64>)> = Vec::new();
        for card in board.cards.iter().filter(|card| ids.contains(&card.id)) {
            let name = source_names(&card.sources[..card.sources.len().min(1)]);
            match queues.iter_mut().find(|(known, _)| *known == name) {
                Some((_, queue)) => queue.push(card.id),
                None => queues.push((name, vec![card.id])),
            }
        }
        if ids.len() > 1 {
            board.refreshing = true;
        }
        let path = path.to_owned();
        cx.spawn(async move |wb, cx| {
            let queues = queues.into_iter().map(|(_, queue)| {
                let (wb, mut cx) = (wb.clone(), cx.clone());
                async move {
                    for id in queue {
                        let Ok(read) = wb.update(&mut cx, |wb, cx| wb.run_agent_card(id, cx)) else {
                            return;
                        };
                        read.await;
                    }
                }
            });
            futures::future::join_all(queues).await;
            let _ = wb.update(cx, |wb, cx| {
                if let Some(board) = wb.agent_chat.board_mut(&path) {
                    board.refreshing = false;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn review_board_card(&mut self, path: &Path, id: u64) {
        if let Some(board) = self.agent_chat.board_mut(path) {
            board.review = Some(Review::Show(id));
        }
    }

    fn approve_board(&mut self, path: &Path, cx: &mut Context<Self>) {
        let Some(board) = self.agent_chat.board_mut(path) else { return };
        let Some(Review::Approve(only)) = board.review.filter(|_| !board.pending()) else { return };
        board.review = None;
        let fingerprints = board.reviewable().iter().map(|&index| board.entries()[index].fingerprint()).collect();
        self.approve_queries(fingerprints);
        self.refresh_board(path, only, cx);
    }

    /// Connects the database a card misses, then reads the cards that waited for it. A second press stops waiting.
    pub(super) fn connect_card_source(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let Some((_, card)) = self.agent_card_mut(id) else { return };
        if card.connecting.take().is_some() {
            cx.notify();
            return;
        }
        let Some(wanted) = card.missing.clone() else { return };
        if !trusted {
            card.missing = None;
            card.problem = Some("Trust the workspace to connect its databases.".into());
            cx.notify();
            return;
        }
        let attempt = next_permission();
        card.connecting = Some(attempt);
        cx.notify();
        let sources = self.agent_sources(cx);
        cx.spawn_in(window, async move |wb, cx| {
            let sources = sources.await;
            let waits = |wb: &mut Self| wb.agent_card_mut(id).is_some_and(|(_, card)| card.connecting == Some(attempt));
            let result = if resolve(&sources.connected, &wanted).is_some() {
                Ok(true)
            } else if let Some(saved) = resolve(&sources.saved, &wanted) {
                let request = wb.update(cx, |wb, _| {
                    (waits(wb) && wb.workspace_trust.is_trusted()).then(|| wb.call_agent_data(json!({ "type": "connect", "saved": saved.id })))
                });
                let Ok(Some(reply)) = request else { return };
                // It waits for a password, so only the person ends it.
                match answer(reply, futures::future::pending()).await {
                    Ok(reply) => Ok(reply["cancelled"] != true),
                    Err(failure) => Err(failure.into_texts().0),
                }
            } else {
                Err(format!("No connection here is named {}. Add it in Databases, then refresh.", wanted.name))
            };
            let _ = wb.update_in(cx, |wb, _, cx| {
                if !waits(wb) {
                    return;
                }
                let Some((place, card)) = wb.agent_card_mut(id) else { return };
                card.connecting = None;
                match (result, place) {
                    (Err(error), _) => {
                        card.missing = None;
                        card.problem = Some(error);
                    }
                    (Ok(false), _) => (),
                    (Ok(true), Place::Board(path)) => wb.board_source_connected(&path, &wanted, cx),
                    (Ok(true), _) => {
                        card.missing = None;
                        wb.run_agent_card(id, cx).detach();
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn board_source_connected(&mut self, path: &Path, source: &Source, cx: &mut Context<Self>) {
        let Some(board) = self.agent_chat.board_mut(path) else { return };
        let mut ids = Vec::new();
        for card in &mut board.cards {
            if card.missing.take_if(|missing| missing.same(source)).is_some() {
                ids.push(card.id);
            }
        }
        // The new login says whether it is production.
        if board.cards.iter().any(|card| ids.contains(&card.id) && !card.approved) {
            board.check = Some(board.check.unwrap_or(false));
            board.review = Some(Review::Approve(None));
        }
        self.read_board_cards(path, ids, cx);
    }

    // Drawing.

    fn agent_board_header(&self, open: &OpenBoard, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let count = open.cards.len();
        let mut names: Vec<&str> = open.cards.iter().flat_map(|card| &card.sources).map(|source| source.name.as_str()).collect();
        names.sort_unstable();
        names.dedup();
        let detail = match (count, names.len()) {
            (0, _) => "No cards yet".to_owned(),
            (1, _) => format!("1 card · {}", names.join(", ")),
            (_, 1..=3) => format!("{count} cards · {}", names.join(", ")),
            (_, sources) => format!("{count} cards · {sources} data sources"),
        };
        let path = open.path.clone();
        let title = div()
            .id("agents-board-title")
            .debug_selector(|| "agents-board-title".into())
            .min_w_0()
            .truncate()
            .text_size(px(16.))
            .line_height(px(22.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(open.title())
            .when(open.board.is_ok(), |title| {
                title
                    .role(Role::Button)
                    .aria_label("Rename Board")
                    .cursor_pointer()
                    .child(self.hover_target(
                        "agents-board-title",
                        super::super::HoverContent::Text("Rename Board".into()),
                        super::super::HoverOptions::element(),
                    ))
                    .on_click(cx.listener({
                        let path = path.clone();
                        move |wb, _, window, cx| wb.rename_board(&path, window, cx)
                    }))
            });
        let mut tools = div().flex().flex_none().items_center().gap(px(2.));
        if open.refreshing {
            tools = tools.child(div().px_1().text_size(px(12.)).text_color(muted).child("Refreshing…"));
        } else if open.cards.iter().any(|card| !card.sources.is_empty()) {
            let path = path.clone();
            tools = tools.child(self.agent_icon("agents-board-refresh", "refresh", "Refresh All", cx, move |wb, _, cx| {
                wb.refresh_board(&path, None, cx)
            }));
        }
        tools = tools.child(self.agent_icon("agents-board-json", "json", "Open as JSON", cx, move |wb, window, cx| {
            wb.open_text_file("file", path.clone(), true, window, cx)
        }));
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .pl(px(PAD))
            .pr(px(10.))
            .pt(px(12.))
            .pb(px(10.))
            .child(
                div().flex_1().min_w_0().flex().flex_col().items_start().child(title).child(
                    div()
                        .max_w_full()
                        .truncate()
                        .text_size(px(12.))
                        .line_height(px(17.))
                        .text_color(muted)
                        .child(detail),
                ),
            )
            .child(tools)
    }

    fn agent_board_strip(&self, id: &'static str, icon: &str, text: String) -> Div {
        let color = self.foreground_or("descriptionForeground");
        div()
            .debug_selector(move || id.into())
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .mx(px(PAD))
            .mb(px(10.))
            .px(px(10.))
            .py(px(6.))
            .rounded(px(self.ui_radius(6.)))
            .bg(self.color("toolbar.hoverBackground"))
            .text_size(px(12.))
            .line_height(px(17.))
            .child(self.icon(icon, 17., 14., color))
            .child(div().flex_1().min_w_0().child(text))
    }

    pub(super) fn agent_board(&self, path: &Path, window: &Window, cx: &mut Context<Self>) -> Div {
        let page = div()
            .debug_selector(|| "agents-board".into())
            .track_focus(&self.agent_chat.page_focus)
            .size_full()
            .flex()
            .flex_col();
        let Some(open) = self.agent_chat.board(path) else {
            return page.p(px(PAD)).child("This board is no longer in the project.");
        };
        if open.check.is_some() && self.workspace_trust.is_trusted() && self.databases_available() {
            let (entity, path) = (cx.weak_entity(), open.path.clone());
            cx.defer(move |cx| drop(entity.update(cx, |wb, cx| wb.check_board(&path, cx))));
        }
        if let Some(review) = open.review {
            return page.child(self.agent_board_review(open, review, window, cx));
        }
        let muted = self.foreground_or("descriptionForeground");
        let keys = open.path.clone();
        let mut page = page
            .on_key_down(cx.listener(move |wb, event: &KeyDownEvent, window, cx| wb.agent_board_key(&keys, event, window, cx)))
            .child(measured(open.width.clone(), columns))
            .child(self.agent_board_header(open, cx));
        if let Some(notice) = &open.notice {
            page = page.child(self.agent_board_strip("agents-board-notice", "info", notice.clone()));
        }
        let count = open.reviewable().len();
        if count > 0 {
            let text = if count == 1 {
                "1 query of this board never ran on this computer.".to_owned()
            } else {
                format!("{count} queries of this board never ran on this computer.")
            };
            let path = open.path.clone();
            page = page.child(
                self.agent_board_strip("agents-board-unapproved", "shield", text).child(
                    self.chip_button("agents-board-review", "Review and Run", true, cx, move |wb, _, cx| {
                        wb.refresh_board(&path, None, cx)
                    })
                    .role(Role::Button)
                    .aria_label("Review and Run"),
                ),
            );
        }
        if let Err(error) = &open.board {
            return page.child(self.agent_board_strip("agents-board-error", "error", error.clone()));
        }
        if open.cards.is_empty() {
            return page.child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .pb(px(60.))
                    .text_color(muted)
                    .child(self.icon("dashboard", 32., 28., muted))
                    .child("Ask about your data in Agents, then choose Pin to Board on a result."),
            );
        }
        let columns = columns(open.width.get());
        let focused = self.agent_chat.page_focus.is_focused(window);
        let mut grid = div()
            .id("agents-board-grid")
            .role(Role::List)
            .aria_label(open.title())
            .grid()
            .grid_cols(columns as u16)
            .gap(px(GAP))
            .px(px(PAD))
            .pb(px(PAD));
        for (index, card) in open.cards.iter().enumerate() {
            grid = grid.child(self.agent_board_cell(open, index, card, focused && open.keyed && open.selected == index, window, cx));
        }
        page.child(self.scrollable(GRID, None, grid, cx).flex_1())
    }

    fn agent_board_cell(&self, open: &OpenBoard, index: usize, card: &Card, selected: bool, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let (path, over, id) = (open.path.clone(), open.path.clone(), card.id);
        let focus = self.color("focusBorder");
        let accept = open.path.clone();
        div()
            .id(("agents-board-card", index))
            .debug_selector(move || format!("agents-board-card-{index}"))
            .role(Role::ListItem)
            .aria_label(card.query.show.title.clone())
            .aria_selected(selected)
            .when(selected, |cell| cell.aria_active_descendant())
            .relative()
            .min_w_0()
            .h(px(CARD))
            .can_drop(move |dragged, _, _| {
                dragged
                    .downcast_ref::<DraggedCard>()
                    .is_some_and(|dragged| dragged.board == accept && dragged.id != id)
            })
            .drag_over::<DraggedCard>(move |cell, dragged, _, _| {
                if dragged.board == over && dragged.id != id {
                    cell.opacity(0.55)
                } else {
                    cell
                }
            })
            .on_drop(cx.listener(move |wb, dragged: &DraggedCard, _, cx| wb.place_board_card(&path, dragged.id, index, cx)))
            .child(self.agent_card(card, Look::Board, window, cx))
            .when(selected, |cell| {
                cell.child(div().absolute().inset_0().rounded(px(self.ui_radius(6.))).border_1().border_color(focus))
            })
    }

    /// A card's title is what the pointer takes: the rows below it scroll and select.
    pub(super) fn draggable_card_title(&self, card: &Card, title: Stateful<Div>) -> Stateful<Div> {
        let board = self.agent_chat.boards.iter().find(|board| board.index(card.id).is_some());
        let Some(board) = board else { return title };
        let dragged = DraggedCard {
            board: board.path.clone(),
            id: card.id,
            title: card.query.show.title.clone().into(),
            foreground: self.foreground_or("foreground"),
            background: self.color("editorWidget.background"),
        };
        title.cursor_grab().on_drag(dragged, |dragged, _, _, cx| cx.new(|_| dragged.clone()))
    }

    fn agent_board_key(&mut self, path: &Path, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_chat.page_focus.is_focused(window) {
            return;
        }
        let Some(board) = self.agent_chat.board_mut(path).filter(|board| !board.cards.is_empty()) else {
            return;
        };
        let modifiers = event.keystroke.modifiers;
        let id = board.cards[board.selected].id;
        let (columns, last) = (columns(board.width.get()), board.cards.len() - 1);
        let target = match event.keystroke.key.as_str() {
            "left" => board.selected.saturating_sub(1),
            "right" => (board.selected + 1).min(last),
            "up" => board.selected.checked_sub(columns).unwrap_or(board.selected),
            "down" if board.selected + columns <= last => board.selected + columns,
            "down" => board.selected,
            "home" => 0,
            "end" => last,
            "enter" if !modifiers.modified() => {
                cx.stop_propagation();
                return self.agent_card_command(id, Command::Tab, window, cx);
            }
            _ => return,
        };
        cx.stop_propagation();
        // The first key shows where the selection is.
        let shown = std::mem::replace(&mut board.keyed, true);
        let target = if shown || modifiers.alt { target } else { board.selected };
        if modifiers.alt {
            return self.place_board_card(path, id, target, cx);
        }
        if modifiers.modified() {
            return;
        }
        board.selected = target;
        // Each card is as tall as the next, so its row says where it is.
        let handle = self.scrollable_handle(GRID);
        let top = (target / columns) as f32 * (CARD + GAP);
        let (offset, height) = (-f32::from(handle.offset().y), f32::from(handle.bounds().size.height));
        if top < offset || top + CARD > offset + height {
            let to = if top < offset { top } else { top + CARD - height };
            handle.set_offset(gpui::point(px(0.), px(-to.max(0.))));
        }
        cx.notify();
    }

    fn agent_board_review(&self, open: &OpenBoard, review: Review, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let (indices, title, text) = match review {
            Review::Approve(_) => (
                open.reviewable(),
                "Run These Queries?".to_owned(),
                "They came with the board's file and never ran on this computer. They only read, and their rows stay here.",
            ),
            Review::Show(id) => (open.index(id).into_iter().collect::<Vec<_>>(), "Query".to_owned(), ""),
        };
        self.text_selection.begin(REVIEW);
        let mut list = div()
            .id("agents-board-review-list")
            .px(px(PAD))
            .pb(px(PAD))
            .flex()
            .flex_col()
            .gap(px(14.))
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx));
        for card in indices.iter().filter_map(|&index| open.cards.get(index)) {
            list = list.child(
                div()
                    .min_w_0()
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap_x_2()
                            .pb(px(4.))
                            .child(div().max_w_full().font_weight(FontWeight::MEDIUM).child(card.query.show.title.clone()))
                            .child(
                                // A decision needs the whole name, so it wraps.
                                div()
                                    .debug_selector(|| "agents-board-review-source".into())
                                    .max_w_full()
                                    .text_size(px(12.))
                                    .text_color(muted)
                                    .child(source_line(&card.query, &card.sources)),
                            )
                            .children(card.production().then(|| self.agent_production_label("agents-board-review-production"))),
                    )
                    .child(self.agent_query_blocks(REVIEW, &blocks(&card.query, &card.sources), window)),
            );
        }
        let approve = matches!(review, Review::Approve(_));
        if indices.is_empty() && approve {
            list = list.child(div().text_color(muted).child("No connection on this computer has the names these queries use."));
        }
        let list = self.text_selection_root(REVIEW, list, cx);
        let close = {
            let path = open.path.clone();
            move |wb: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
                if let Some(board) = wb.agent_chat.board_mut(&path) {
                    board.review = None;
                }
                window.focus(&wb.agent_chat.page_focus.clone(), cx);
            }
        };
        let path = open.path.clone();
        let mut buttons = div()
            .flex()
            .flex_none()
            .gap_2()
            .px(px(PAD))
            .py(px(10.))
            .border_t_1()
            .border_color(self.color("editorWidget.border"));
        if approve && open.pending() {
            buttons = buttons.items_center().child(
                div()
                    .debug_selector(|| "agents-board-checking".into())
                    .text_size(px(12.))
                    .text_color(muted)
                    .child("Checking connections…"),
            );
        } else if approve && !indices.is_empty() {
            buttons = buttons.child(
                self.chip_button("agents-board-approve", "Run Queries", true, cx, move |wb, _, cx| wb.approve_board(&path, cx))
                    .role(Role::Button)
                    .aria_label("Run Queries"),
            );
        }
        let label = if approve { "Cancel" } else { "Back to Board" };
        buttons = buttons.child(
            self.chip_button("agents-board-review-close", label, !approve, cx, close)
                .role(Role::Button)
                .aria_label(label),
        );
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex_none()
                    .px(px(PAD))
                    .pt(px(12.))
                    .pb(px(10.))
                    .child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).child(title))
                    .when(!text.is_empty(), |header| {
                        header.child(div().text_size(px(12.)).line_height(px(17.)).text_color(muted).child(text))
                    }),
            )
            .child(self.scrollable(REVIEW, None, list, cx).flex_1())
            .child(buttons)
    }
}

#[cfg(test)]
mod tests;
