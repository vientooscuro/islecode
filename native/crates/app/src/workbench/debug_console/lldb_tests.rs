use super::tests::{adapter_traffic, lldb_workbench};
use super::*;
use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};

fn answer(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, request: &Value, body: Value) {
    workbench.update(cx, |wb, _| {
        wb.debug.sessions[0].accept_response(&json!({
            "type": "response", "request_seq": request["seq"], "success": true, "command": request["command"], "body": body
        }));
    });
    cx.run_until_parked();
}

fn click(cx: &mut VisualTestContext, id: &'static str) {
    let bounds = cx.debug_bounds(id).unwrap_or_else(|| panic!("missing {id}"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    cx.run_until_parked();
}

#[gpui::test]
fn lldb_print_is_a_snapshot_and_copy_or_reuse_never_evaluates_it_again(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.debug.sessions[0].capabilities = json!({"supportsClipboardContext":true});
        wb.debug.focus.frame = Some(5);
        wb.evaluate_in_repl("p ports".into(), window, cx);
    });
    let request = adapter_traffic(&receiver).0.remove(0);
    let output = "([Stop]) 1 value {\n  [0] = (name = \"Tórshavn 🛟\", population = 14222)\n}\n";
    answer(&wb, cx, &request, json!({"result":output,"variablesReference":0}));
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    click(cx, "lldb-toggle-0-1");
    let name = cx.debug_bounds("lldb-node-0-2").expect("name revealed");
    cx.simulate_mouse_down(name.center(), MouseButton::Right, Modifiers::none());
    let args = wb.read_with(cx, |wb, _| wb.context_menu.as_ref().unwrap().args.clone());
    cx.simulate_keystrokes("escape");
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.execute_command("debug.replCopy", args.clone(), window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "\"Tórshavn 🛟\"");
        drop(wb.execute_command("islecode.lldb.copyExpression", args.clone(), window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "ports[0].name");
        wb.debug_console.input.select(2, 7);
        drop(wb.execute_command("islecode.lldb.useInInput", args.clone(), window, cx));
        assert_eq!(wb.debug_console.input.value, "p ports[0].name");
        wb.debug_console.input.undo(false);
        assert_eq!(wb.debug_console.input.value, "p count");
        assert_eq!(wb.repl_visible_content(), format!("p ports\n{output}"));
        let root = vec![json!(0),json!(true),json!(wb.debug.repl[0].id())];
        drop(wb.execute_command("debug.replCopy", root, window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), output);
        drop(wb.execute_command("islecode.lldb.toggleRaw", args.clone(), window, cx));
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.execute_command("islecode.lldb.toggleRaw", args, window, cx));
        drop(wb.execute_command("debug.collapseRepl", vec![], window, cx));
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some());
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    assert!(!adapter_traffic(&receiver).0.iter().any(|request| matches!(request["command"].as_str(), Some("evaluate" | "variables"))));
}

#[gpui::test]
fn lldb_reference_loads_once_and_cannot_read_a_reused_handle_after_a_step(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("island".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"Stop","type":"Stop","variablesReference":4294967296u64}));
    click(cx, "lldb-toggle-0-0");
    let sent = adapter_traffic(&receiver).0;
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["command"], "variables");
    assert_eq!(sent[0]["arguments"]["variablesReference"], 4294967296u64);
    click(cx, "lldb-toggle-0-0");
    answer(&wb, cx, &sent[0], json!({"variables":[
        {"name":"name","value":"\"Tórshavn\"","type":"String","evaluateName":"$R0.name"},
        {"name":"weather","value":"Weather","variablesReference":101},
        {"name":"harbor","value":"Harbor","variablesReference":102}
    ]}));
    assert!(cx.debug_bounds("lldb-node-0-1").is_none(), "a late reply must not reopen a folded row");
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some());
    assert!(adapter_traffic(&receiver).0.is_empty());
    click(cx, "lldb-toggle-0-2");
    let request = adapter_traffic(&receiver).0.remove(0);
    assert_eq!(request["arguments"]["variablesReference"], 101);
    wb.update(cx, |wb, _| wb.debug.sessions[0].continue_threads(None));
    answer(&wb, cx, &request, json!({"variables":[{"name":"stale","value":"0"}]}));
    assert!(cx.debug_bounds("lldb-node-0-4").is_none());
    assert!(cx.debug_bounds("lldb-status-0-2").is_some());
    click(cx, "lldb-toggle-0-3");
    assert!(adapter_traffic(&receiver).0.is_empty());
    assert!(cx.debug_bounds("lldb-status-0-3").is_some());
    click(cx, "lldb-toggle-0-0");
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some(), "loaded children remain readable");
}

#[gpui::test]
fn lldb_object_keyboard_navigation_preserves_the_command_draft(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.load_keybindings(crate::keybindings::default_keybindings(&[]), "/nonexistent/User/keybindings.json".into());
        wb.evaluate_in_repl("po stops".into(), window, cx);
    });
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"▿ 1 element\n  ▿ 0 : Stop\n    - name : \"Havn\"\n\n"}));
    cx.simulate_keystrokes("alt-up");
    wb.update_in(cx, |wb, window, _| assert!(wb.debug_console.focus.is_focused(window)));
    cx.simulate_keystrokes("right right");
    assert!(cx.debug_bounds("lldb-node-0-2").is_some());
    cx.simulate_keystrokes(&crate::keybindings::primary_keys("down secondary-c"));
    wb.update(cx, |_, cx| assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "\"Havn\""));
    cx.simulate_keystrokes("left left");
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    cx.simulate_keystrokes("escape");
    wb.update_in(cx, |wb, window, _| {
        assert!(wb.debug_console.input_focus.is_focused(window));
        assert_eq!(wb.debug_console.input.value, "p count");
    });
    assert!(adapter_traffic(&receiver).0.is_empty());
}

#[gpui::test]
fn lldb_output_reference_can_be_cleared_while_loading(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update(cx, |wb, cx| {
        wb.debug.repl.push(ReplElement::Variable {
            id: next_repl_id(), session_id: "a".into(), severity: Severity::Info,
            variable: Variable { variables_reference: 8, type_name: Some("Item".into()), ..Default::default() },
        });
        wb.index_lldb_tree(0);
        cx.notify();
    });
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let args = wb.lldb_row(0, false).args();
        drop(wb.execute_command("islecode.lldb.toggleRaw", args, window, cx));
    });
    cx.run_until_parked();
    click(cx, "lldb-toggle-0-0");
    let request = adapter_traffic(&receiver).0.remove(0);
    wb.update(cx, |wb, cx| {
        wb.clear_repl();
        wb.append_to_repl("a", "new output", Severity::Info, None, cx);
    });
    answer(&wb, cx, &request, json!({"variables":[{"name":"stale","value":"0"}]}));
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    assert_eq!(wb.read_with(cx, |wb, _| wb.repl_visible_content()), "new output\n");
}

#[gpui::test]
fn lldb_lazy_evaluations_wait_for_expansion_and_do_not_survive_clear(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    let lazy = json!({"result":"","type":"Item","variablesReference":8,"presentationHint":{"lazy":true}});
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("item".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    wb.update(cx, |wb, _| wb.clear_repl());
    answer(&wb, cx, &request, lazy.clone());
    assert!(adapter_traffic(&receiver).0.is_empty());
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("other".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, lazy);
    assert!(adapter_traffic(&receiver).0.is_empty());
    click(cx, "lldb-toggle-0-0");
    let requests = adapter_traffic(&receiver).0;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["arguments"]["variablesReference"], 8);
    answer(&wb, cx, &requests[0], json!({"variables":[{"name":"other","value":"42","variablesReference":0}]}));
    wb.update_in(cx, |wb, window, _| assert!(wb.debug_console.focus.is_focused(window)));
    cx.simulate_keystrokes("ctrl-c");
    wb.update(cx, |wb, cx| {
        assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("42"));
        assert!(!wb.repl_visible_content().contains("42"), "Copy All should keep the original transcript");
    });
}

fn type_text(wb: &Entity<Workbench>, cx: &mut VisualTestContext, text: &str) {
    wb.update_in(cx, |wb, window, cx| {
        wb.input_replace(InputId::DebugConsole, None, text, false, window, cx);
    });
    cx.run_until_parked();
}

fn start_input(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update_in(cx, |wb, window, cx| {
        wb.load_keybindings(crate::keybindings::default_keybindings(&[]), "/nonexistent/User/keybindings.json".into());
        wb.debug_console.input = InputBox::default();
        window.focus(&wb.debug_console.input_focus, cx);
        cx.notify();
    });
    cx.run_until_parked();
}

#[gpui::test]
fn lldb_block_executes_once_and_history_keeps_the_header_on_its_own_line(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    start_input(&wb, cx);
    let single = cx.debug_bounds("lldb-editor").unwrap().size.height;
    type_text(&wb, cx, "p");
    type_text(&wb, cx, "o");
    cx.simulate_keystrokes("enter enter");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po\n"));
    type_text(&wb, cx, "let a = 5");
    cx.simulate_keystrokes("shift-enter");
    type_text(&wb, cx, "let b = a+5");
    cx.simulate_keystrokes("shift-enter");
    type_text(&wb, cx, "print(b)");
    let block = "po\nlet a = 5\nlet b = a+5\nprint(b)";
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, block);
        let (lines, caret, _) = wb.input_drawn_rows(InputId::DebugConsole);
        assert_eq!(lines.join("\n"), block);
        assert_eq!(caret, 3);
    });
    assert!(cx.debug_bounds("lldb-editor").unwrap().size.height > single);
    cx.simulate_keystrokes("up");
    wb.read_with(cx, |wb, _| assert_eq!(wb.input_drawn_rows(InputId::DebugConsole).1, 2));
    cx.simulate_keystrokes("down");
    wb.read_with(cx, |wb, _| assert_eq!(wb.input_drawn_rows(InputId::DebugConsole).1, 3));
    assert!(adapter_traffic(&receiver).0.is_empty());
    cx.simulate_keystrokes("enter");
    let requests = adapter_traffic(&receiver).0;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["command"], "evaluate");
    assert_eq!(requests[0]["arguments"]["expression"], "po let a = 5\nlet b = a+5\nprint(b)");
    wb.read_with(cx, |wb, _| {
        assert!(wb.debug_console.input.value.is_empty());
        assert!(matches!(&wb.debug.repl[0], ReplElement::Evaluation { input, .. } if input == block));
    });
    assert_eq!(cx.debug_bounds("lldb-editor").unwrap().size.height, single);
    cx.simulate_keystrokes("up");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, block));
    cx.simulate_keystrokes("down");
    wb.read_with(cx, |wb, _| assert!(wb.debug_console.input.value.is_empty()));
}

#[gpui::test]
fn lldb_block_paste_at_selection_is_undoable_and_does_not_send_commands(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    start_input(&wb, cx);
    let pasted = "let 🌊 = 7\r\nif 🌊 > 0 {\r  print(🌊)\r\n}\n";
    let block = "po\nlet 🌊 = 7\nif 🌊 > 0 {\n  print(🌊)\n}\n// ok";
    type_text(&wb, cx, "po\nreplace// ok");
    for via_menu in [false, true] {
        wb.update_in(cx, |wb, window, cx| {
            wb.debug_console.input.select(3, 10);
            cx.write_to_clipboard(gpui::ClipboardItem::new_string(pasted.into()));
            if via_menu {
                drop(wb.execute_command("debug.replPaste", vec![], window, cx));
            }
        });
        if !via_menu {
            cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-v" } else { "ctrl-v" });
        }
        wb.update_in(cx, |wb, window, cx| {
            assert_eq!(wb.debug_console.input.value, block);
            wb.input_text_command("undo", window, cx).unwrap();
            assert_eq!(wb.debug_console.input.value, "po\nreplace// ok");
            assert_eq!(wb.debug_console.input.selection, (3, 10));
        });
    }
    type_text(&wb, cx, pasted);
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, block));
    assert!(adapter_traffic(&receiver).0.is_empty());
    click(cx, "lldb-run");
    let calls = adapter_traffic(&receiver).0;
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["arguments"]["expression"], block.replacen('\n', " ", 1));
}

#[gpui::test]
fn lldb_block_shift_enter_overrides_the_suggestion_widget_but_shift_tab_accepts(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    start_input(&wb, cx);
    type_text(&wb, cx, "frame v");
    cx.simulate_keystrokes("ctrl-space");
    assert!(cx.debug_bounds("repl-suggest-widget").is_some());
    cx.simulate_keystrokes("shift-enter");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "frame v\n");
        assert!(wb.debug_console.suggest.is_none());
    });
    wb.update_in(cx, |wb, window, cx| _ = wb.input_text_command("undo", window, cx));
    cx.simulate_keystrokes("ctrl-space shift-tab");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value.trim_end(), "frame variable"));
    assert!(adapter_traffic(&receiver).0.is_empty());
}

#[gpui::test]
fn lldb_editing_keys_keep_selection_and_deletion_in_the_console(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    start_input(&wb, cx);
    type_text(&wb, cx, "po\nlet t = \"🌊\"\ntxx");
    cx.simulate_keystrokes("left backspace delete home shift-end");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "po\nlet t = \"🌊\"\nt");
        assert_eq!(wb.debug_console.input.selected_text(), "t");
    });
    cx.simulate_keystrokes("shift-enter");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po\nlet t = \"🌊\"\n\n"));
    cx.simulate_keystrokes("up up end shift-left shift-left");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.selected_text(), "🌊\""));
    assert!(adapter_traffic(&receiver).0.is_empty());
}

#[gpui::test]
fn lldb_editing_keys_never_modify_the_source_behind_the_console(cx: &mut TestAppContext) {
    let (wb, _receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.open_untitled(None, window, cx);
        drop(wb.execute_command("type", vec![json!({"text":"ab"})], window, cx));
        drop(wb.execute_command("cursorLeft", Vec::new(), window, cx));
    });
    start_input(&wb, cx);
    type_text(&wb, cx, "po\nlet a = 1\nprint(a)");
    cx.simulate_keystrokes("up");
    let before = wb.read_with(cx, |wb, _| wb.debug_console.input.selection);
    cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-l" } else { "ctrl-l" });
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.selected_text(), "let a = 1\n"));
    // Clean Build Folder has the chord on macOS and leaves the line alone.
    if cfg!(target_os = "macos") {
        cx.simulate_keystrokes("cmd-shift-k");
        wb.update_in(cx, |wb, window, cx| {
            assert_eq!(wb.debug_console.input.value, "po\nlet a = 1\nprint(a)");
            assert!(wb.repl_edit_key("editor.action.deleteLines", window, cx));
        });
    } else {
        cx.simulate_keystrokes("ctrl-shift-k");
    }
    wb.update_in(cx, |wb, window, cx| {
        assert_eq!(wb.debug_console.input.value, "po\nprint(a)");
        wb.input_text_command("undo", window, cx).unwrap();
        assert_eq!(wb.debug_console.input.value, "po\nlet a = 1\nprint(a)");
        assert_eq!(wb.debug_console.input.selection, (3, 13));
        wb.debug_console.input.select(before.0, before.1);
    });
    #[cfg(target_os = "macos")]
    {
        cx.simulate_keystrokes("home right ctrl-t cmd-u");
        wb.read_with(cx, |wb, _| assert!(wb.debug_console.input.value.contains("elt a = 1")));
    }
    wb.update(cx, |wb, _| wb.debug.sessions[0].terminated = true);
    let draft = wb.read_with(cx, |wb, _| wb.debug_console.input.value.clone());
    cx.simulate_keystrokes("backspace delete");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, draft);
        let editor = wb.editors.active().unwrap();
        assert_eq!(editor.document().lines, ["ab"]);
        assert_eq!(editor.selections[0].head.column, 1);
    });
}

#[gpui::test]
fn lldb_alt_up_preserves_a_block_in_another_session_and_finds_merged_results(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    start_input(&wb, cx);
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("po point".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"(Point) (x = 1, y = 2)","variablesReference":9}));
    wb.update(cx, |wb, cx| {
        let mut other = crate::debug::session::Session::new("b".into(), 8, json!({"type":"lldb-dap"}), json!({}), None, json!({}));
        other.initialized = true;
        wb.debug.sessions.push(other);
        wb.debug.focus.session = Some("b".into());
        wb.debug_console.input.set_value("po\nlet x = 1\nx".into());
        cx.notify();
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("alt-up");
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.debug_console.input.value, "po\nlet x = 1\nx");
        wb.debug.sessions[1].configuration["type"] = json!("node");
        wb.debug.sessions[0].parent = Some("b".into());
        wb.debug.sessions[0].options["repl"] = json!("mergeWithParent");
        wb.debug.focus.session = Some("a".into());
        cx.notify();
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("alt-up");
    wb.update_in(cx, |wb, window, _| assert!(wb.debug_console.focus.is_focused(window)));
}

#[gpui::test]
fn lldb_scrollback_copies_wrapped_rows_across_viewports_and_keeps_their_height(cx: &mut TestAppContext) {
    let (wb, _receiver, cx) = lldb_workbench(cx);
    // Narrow headless viewport to force the first line to wrap.
    cx.simulate_resize(gpui::size(px(922.), px(691.)));
    let lines: Vec<String> = (0..220).map(|i| {
        if i == 0 { "naïve 🌊 ".repeat(21) } else { format!("frame {i:03}") }
    }).collect();
    let scroll = wb.update(cx, |wb, cx| {
        for line in &lines {
            wb.append_to_repl("a", &format!("{line}\n"), Severity::Info, None, cx);
        }
        wb.scrollable_handle("repl-tree")
    });
    cx.run_until_parked();
    let first_size = scroll.bounds_for_item(0).unwrap().size;
    assert!(first_size.height > scroll.bounds_for_item(1).unwrap().size.height, "{first_size:?}");
    let maximum = scroll.max_offset().y;
    scroll.set_offset(Default::default());
    wb.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    assert_eq!(scroll.bounds_for_item(0).unwrap().size, first_size);
    let start = cx.debug_bounds("repl-element-0").unwrap().origin + gpui::point(px(1.), px(6.));
    cx.simulate_click(start, Modifiers::none());
    scroll.set_offset(gpui::point(px(0.), -maximum));
    wb.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    assert_eq!(scroll.max_offset().y, maximum);
    let end = cx.debug_bounds("repl-element-219").unwrap().origin + gpui::point(px(130.), px(6.));
    cx.simulate_click(end, Modifiers::shift());
    wb.read_with(cx, |wb, _| {
        let copied = wb.text_selection.to_text();
        assert_eq!(copied.lines().count(), lines.len());
        assert_eq!(copied, lines.join("\n"));
    });
}

#[gpui::test]
fn lldb_expanding_at_the_bottom_shows_the_start_of_each_page(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    let scroll = wb.update_in(cx, |wb, window, cx| {
        for i in 0..30 {
            wb.append_to_repl("a", &format!("visit {i}\n"), Severity::Info, None, cx);
        }
        wb.evaluate_in_repl("ports".into(), window, cx);
        wb.scrollable_handle("repl-tree")
    });
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"200 values","indexedVariables":200,"variablesReference":8}));
    assert_eq!(scroll.offset().y, -scroll.max_offset().y);
    for start in [0, 100] {
        if start == 0 {
            click(cx, "lldb-toggle-30-0");
        } else {
            scroll.set_offset(gpui::point(px(0.), -scroll.max_offset().y));
            wb.update(cx, |_, cx| cx.notify());
            cx.run_until_parked();
            click(cx, "lldb-status-30-0");
        }
        let request = adapter_traffic(&receiver).0.remove(0);
        assert_eq!(request["arguments"]["start"], start);
        let page: Vec<_> = (start..start + 100).map(|i| json!({"name":format!("[{i}]"),"value":i.to_string()})).collect();
        answer(&wb, cx, &request, json!({"variables":page}));
        // Reveal uses the freshly laid-out row bounds on the next platform frame.
        cx.update(|window, cx| {
            window.simulate_next_frame(cx);
            drop(window.draw(cx));
        });
        let viewport = cx.debug_bounds("repl-tree").unwrap();
        let first_rows = if start == 0 { ["lldb-node-30-0", "lldb-node-30-1"] } else { ["lldb-node-30-101", "lldb-node-30-102"] };
        for i in first_rows {
            let row = cx.debug_bounds(i).unwrap();
            assert!(row.top() >= viewport.top() && row.bottom() <= viewport.bottom(), "{i}: {row:?} outside {viewport:?}");
        }
    }
}

#[gpui::test]
fn lldb_opening_find_cannot_select_a_different_log_line(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("p island".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"(Stop) (name = \"Havn\", id = 1)","variablesReference":0}));
    wb.update(cx, |wb, cx| {
        for line in ["AAAA\n", "BBBB\n", "CCCC\n"] {
            wb.append_to_repl("a", line, Severity::Info, None, cx);
        }
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-2").is_some());
    let row = cx.debug_bounds("repl-element-1").unwrap();
    cx.simulate_click(row.origin + gpui::point(px(1.), px(6.)), Modifiers::none());
    cx.simulate_click(row.origin + gpui::point(px(70.), px(6.)), Modifiers::shift());
    wb.update_in(cx, |wb, window, cx| {
        assert_eq!(wb.text_selection.to_text(), "AAAA");
        wb.open_repl_find(window, cx);
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    wb.read_with(cx, |wb, _| assert!(wb.text_selection.is_collapsed(), "{}", wb.text_selection.to_text()));
}
