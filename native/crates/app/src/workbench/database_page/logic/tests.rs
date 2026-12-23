use serde_json::json;

use super::*;

fn table(columns: &[&str], types: &[Option<&str>], rows: &[&[Option<&str>]]) -> Table {
    Table {
        columns: columns.iter().map(|&name| name.into()).collect(),
        types: (0..columns.len()).map(|c| types.get(c).copied().flatten().map(str::to_owned)).collect(),
        rows: rows.iter().map(|row| row.iter().map(|cell| cell.map(Into::into)).collect()).collect(),
    }
}

fn by(column: usize, descending: bool) -> Option<Sort> {
    Some(Sort { column, descending })
}

fn all(table: &Table) -> Vec<u32> {
    arrange(table, "", None)
}

#[test]
fn sorting_is_numeric_aware_keeps_null_last_and_filters_the_loaded_rows() {
    let rows = table(&["n", "t"], &[], &[&[Some("10"), Some("b10")], &[Some("9"), Some("B2")], &[None, None], &[Some("-1.5"), Some("")]]);
    assert!(is_numeric(None, &rows.rows, 0));
    assert!(!is_numeric(None, &rows.rows, 1));
    assert!(!is_numeric(Some("int4[]"), &rows.rows, 0));
    assert!(!is_numeric(Some("varchar(20)"), &rows.rows, 0));
    assert_eq!(arrange(&rows, "", by(0, false)), [3, 1, 0, 2]);
    assert_eq!(arrange(&rows, "", by(0, true)), [0, 1, 3, 2]);
    assert_eq!(arrange(&rows, "", by(1, false)), [3, 1, 0, 2]);
    assert_eq!(arrange(&rows, "", by(1, true)), [0, 1, 3, 2]);
    assert_eq!(arrange(&rows, "B", None), [0, 1]);
    assert_eq!(arrange(&rows, "null", None), [2]);
    let keys = table(&["id"], &[Some("int8")], &[&[Some("9223372036854775807")], &[Some("9223372036854775806")]]);
    assert_eq!(arrange(&keys, "", by(0, false)), [1, 0]);
}

#[test]
fn types_decide_as_the_pattern_of_the_extension() {
    for kind in ["INT", "int unsigned", "double precision", "numeric(10,2)", "bigint", "year"] {
        assert!(is_numeric(Some(kind), &[], 0), "{kind}");
    }
    for kind in ["interval", "int4range", "timestamp", "numeric[]", "text"] {
        assert!(!is_numeric(Some(kind), &[], 0), "{kind}");
    }
    assert!(!is_numeric(None, &[vec![None], vec![Some("".into())]], 0));
}

/// Every pair of an ascending list, so the order is total whatever the notation.
#[test]
fn numbers_compare_exactly_in_every_notation() {
    let ascending = [
        "-Infinity", "-1e400", "-9007199254740993", "-9007199254740992.5", "-10", "-9.5", "-0.01", "0", "1e-400", ".05", "0.5", "1", "1.0000000000000000001",
        "9.99", "+10", "1.5e1", "99", "1e2", "9007199254740992", "9007199254740992.5", "9007199254740993", "1e400", "Infinity", "NaN",
    ];
    for (i, a) in ascending.iter().enumerate() {
        for (j, b) in ascending.iter().enumerate() {
            assert_eq!(Number::read(a).compare(&Number::read(b)), i.cmp(&j), "{a} and {b}");
        }
    }
    for (a, b) in [("1", "1.00"), ("100", "1e2"), ("-0", "0.0"), ("", "0"), ("007", "7"), (" 12 ", "12"), ("inf", "NaN")] {
        assert_eq!(Number::read(a).compare(&Number::read(b)), Ordering::Equal, "{a} and {b}");
    }
}

#[test]
fn text_sorts_by_number_and_letter_without_case_or_accent_and_stays_stable() {
    let rows = table(&["t"], &[Some("text")], &[&[Some("item 10")], &[Some("Item 2")], &[Some("é")], &[Some("E")], &[None], &[Some("ITEM 2")]]);
    assert_eq!(arrange(&rows, "", by(0, false)), [2, 3, 1, 5, 0, 4]);
    assert_eq!(arrange(&rows, "", by(0, true)), [0, 1, 5, 2, 3, 4]);
    assert_eq!(arrange(&rows, "É", None), [2]);
}

#[test]
fn a_header_cycles_through_ascending_descending_and_unsorted() {
    let first = next_sort(None, 2);
    let second = next_sort(first, 2);
    assert_eq!([first, second, next_sort(second, 2)], [by(2, false), by(2, true), None]);
    assert_eq!(next_sort(second, 0), by(0, false));
}

#[test]
fn copies_keep_null_and_the_empty_string_apart() {
    let rows = table(&["id", "note"], &[], &[&[Some("1"), None], &[Some("2"), Some("")], &[Some("3"), Some("a|\"b\",\nc")]]);
    assert_eq!(to_csv(&rows, &all(&rows)), "id,note\r\n1,\r\n2,\"\"\r\n3,\"a|\"\"b\"\",\nc\"\r\n");
    assert_eq!(to_markdown(&rows, &all(&rows)), "| id | note |\n| --- | --- |\n| 1 | NULL |\n| 2 |  |\n| 3 | a\\|\"b\",<br>c |\n");
    assert_eq!(to_csv(&rows, &[1]), "id,note\r\n2,\"\"\r\n");
    let rows = table(&["n", "n", "big"], &[Some("int4"), Some("text"), Some("int8")], &[&[Some("1"), Some("1"), Some("9223372036854775807")], &[None, Some(""), Some("2")]]);
    assert_eq!(
        serde_json::from_str::<Value>(&to_json(&rows, &all(&rows))).unwrap(),
        json!([{ "n": 1, "n_2": "1", "big": "9223372036854775807" }, { "n": null, "n_2": "", "big": 2 }])
    );
    assert_eq!(to_json(&rows, &[1]), "[\n  {\n    \"n\": null,\n    \"n_2\": \"\",\n    \"big\": 2\n  }\n]");
    assert_eq!(to_json(&rows, &[]), "[]");
}

#[test]
fn json_keeps_every_column_and_every_digit() {
    let one = Some("1");
    let rows = table(&["n", "n", "n", "n_2"], &[], &[&[one, one, one, one]]);
    assert_eq!(serde_json::from_str::<Value>(&to_json(&rows, &[0])).unwrap(), json!([{ "n": "1", "n_3": "1", "n_4": "1", "n_2": "1" }]));
    for (text, exact) in [
        ("0", true), ("-1.5", true), ("1e+21", true), ("1.5e-7", true), ("9007199254740992", true),
        ("-0", false), ("1.50", false), ("007", false), (".5", false), ("9007199254740993", false), ("NaN", false), ("Infinity", false), ("inf", false),
    ] {
        assert_eq!(is_exact_number(text), exact, "{text}");
    }
}

#[test]
fn the_inspector_lays_out_json_and_keeps_its_numbers() {
    let pretty = |text: &str| super::pretty(&Some(text.into()));
    assert_eq!(super::pretty(&None), "NULL");
    assert_eq!(pretty("plain"), "plain");
    assert_eq!(pretty("{not json"), "{not json");
    assert_eq!(
        pretty(r#" {"id":9007199254740993,"a":[1, 2.50],"e":{ },"l":[],"s":"\u0436 \"{,:"}"#),
        "{\n  \"id\": 9007199254740993,\n  \"a\": [\n    1,\n    2.50\n  ],\n  \"e\": {},\n  \"l\": [],\n  \"s\": \"ж \\\"{,:\"\n}"
    );
    let deep = |levels: usize, inside: &str| "[".repeat(levels) + inside + &"]".repeat(levels);
    let (nested, wide) = (deep(16384, ""), deep(127, &"1,".repeat(8192).replace(",", ",1,").trim_end_matches(',').to_owned()));
    assert_eq!(pretty(&nested), nested);
    assert_eq!(pretty(&wide), wide);
}

#[test]
fn the_layout_windows_columns_and_rows() {
    let edges = offsets(&[100., 100., 100., 100.]);
    assert_eq!(edges, [0., 100., 200., 300., 400.]);
    assert_eq!(visible_columns(&edges, 0., 150., 0), 0..2);
    assert_eq!(visible_columns(&edges, 210., 100., 1), 1..4);
    assert_eq!(visible_columns(&edges, 210., 90., 0), 2..3);
    assert_eq!(visible_columns(&[0.], 0., 100., 1), 0..0);
    assert_eq!(visible_rows(250, 24., 2400., 240., 2), 98..112);
    assert_eq!(visible_rows(3, 24., 0., 240., 6), 0..3);
    assert_eq!(visible_rows(0, 24., 0., 240., 6), 0..0);
    let long = "x".repeat(500);
    assert_eq!(fit_width(&[vec![Some(long.as_str().into())]], 0, "a", Some("text"), 7., 320.), 320.);
    assert_eq!(fit_width(&[vec![Some("1".into())]], 0, "a", None, 7., 320.), 64.);
    assert_eq!(one_line("a\nb", 9), "a b");
    assert_eq!(one_line(&long, 3), "xxx…");
}

#[test]
fn a_reference_finds_its_table_and_a_draft_carries_the_hint_of_an_error_not_its_text() {
    let items = [
        json!({ "kind": "Action", "schema": "base", "name": "people" }),
        json!({ "kind": "Entity", "schema": "base", "name": "people" }),
        json!({ "kind": "Table", "name": "customers" }),
    ];
    assert_eq!(find_reference(&items, "base.people.id"), Some(1));
    assert_eq!(find_reference(&items, "customers.id"), Some(2));
    assert_eq!(find_reference(&items, "other.people.id"), None);
    let draft = ask_draft(
        AskKind::Error,
        "public.users",
        "insert into users(email) select \"email\" from staged",
        Some("The database refused the query (error 1062)."),
    );
    assert!(draft.contains("on public.users failed"));
    assert!(draft.contains("Error: The database refused the query (error 1062).\n"));
    assert!(ask_draft(AskKind::Error, "", "select 1", None).contains("Error: The request failed."));
    assert!(ask_draft(AskKind::Structure, "public.users", "", None).contains("structure of public.users"));
    assert_eq!(ask_draft(AskKind::Results, "", "select 1", None), "Help me analyze the results of this query:\n\n```\nselect 1\n```");
    assert_eq!(
        ask_draft(AskKind::Slow(Some(2440)), "public.orders", "select 1", None),
        "Look at the plan of this query on public.orders, which took 2.4 s, and suggest how to make it faster:\n\n```\nselect 1\n```"
    );
    assert_eq!(ask_draft(AskKind::Slow(Some(30)), "crm.people", "", None), "Look at the plan of the UserView crm.people and suggest how to make it faster.");
    assert_eq!(["1000", "1000.5", "2440", "x", "inf"].map(slow), [None, Some(1000), Some(2440), None, None]);
    assert!(ask_draft(AskKind::Results, "", &"x".repeat(5000), None).ends_with(&format!("{}\n…\n```", "x".repeat(4000))));
}

#[test]
fn a_result_gets_one_cell_per_column() {
    let table = Table::parse(&json!({ "columns": ["a", "b"], "types": ["int4", null], "rows": [["1", null], ["2"], [3, true, "extra"]] }));
    assert_eq!(table.types, [Some("int4".into()), None]);
    assert_eq!(table.rows, [vec![Some("1".into()), None], vec![Some("2".into()), None], vec![Some("3".into()), Some("true".into())]]);
    assert!(Table::parse(&json!({ "affected": 3 })).columns.is_empty());
}
