use std::collections::{HashMap, HashSet};

use super::*;

const STOPS: [&str; 5] = ["#529D52", "#BE7070", "#3D7676", "#BE9970", "#9D527C"];

fn spectrum() -> Spectrum {
    Spectrum::new(&STOPS.map(|hex| Rgba::try_from(hex).unwrap()))
}

#[test]
fn islands_light_preserves_custom_variable_colors_and_legible_default_stops() {
    let white = rgb(0xffffff);
    let light = Spectrum::for_light_background(&DEFAULT_STOPS.map(rgb), white);
    assert_eq!(light.len(), spectrum().len());
    assert!(light.0.iter().all(|c| crate::theme::contrast_ratio(Rgba::from(*c), white) >= 4.5));
    let custom = [rgb(0x019999), rgb(0xfebb87)];
    assert_eq!(Spectrum::for_light_background(&custom, white), Spectrum::new(&custom));
}

struct Document {
    lines: Vec<String>,
    rainbow: ModelRainbow,
}

impl Document {
    fn new(language: &str, text: &str) -> Document {
        let lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
        let rainbow = ModelRainbow::for_language(language, &lines, spectrum().len()).unwrap();
        let mut document = Document { lines, rainbow };
        document.analyze();
        document
    }

    fn analyze(&mut self) {
        let result = self.rainbow.next_job().run();
        assert!(self.rainbow.accept(result).is_ok());
    }

    /// Replaces `start..end` (0-based line, UTF-16 column) as the editor does.
    fn edit(&mut self, start: (usize, usize), end: (usize, usize), text: &str) {
        let change = ContentChange { start_line: start.0 + 1, start_column: start.1 + 1, end_line: end.0 + 1, end_column: end.1 + 1, range_offset: 0, range_length: 0, text: text.replace('\n', "\r\n") };
        let prefix = &self.lines[start.0][..byte_column(&self.lines[start.0], start.1)];
        let suffix = &self.lines[end.0][byte_column(&self.lines[end.0], end.1)..];
        let joined = format!("{prefix}{text}{suffix}");
        self.lines.splice(start.0..=end.0, joined.split('\n').map(str::to_owned));
        self.rainbow.accept_edit(&change);
    }

    fn line(&self, index: usize) -> Vec<(&str, u8)> {
        let line = &self.lines[index];
        let text = |range: &RainbowRange| &line[byte_column(line, range.start as usize)..byte_column(line, range.end as usize)];
        self.rainbow.lines.line(index).iter().map(|range| (text(range), range.color)).collect()
    }

    /// The colored names of each line.
    fn names(&self) -> Vec<String> {
        (0..self.lines.len()).map(|index| self.line(index).iter().map(|(name, _)| *name).collect::<Vec<_>>().join(" ")).collect()
    }

    fn color(&self, line: usize, name: &str) -> u8 {
        self.line(line).iter().find(|(found, _)| *found == name).unwrap_or_else(|| panic!("{name} has no color in line {line}")).1
    }
}

/// `cases`: a line of code, then the names colored in it.
fn check(language: &str, cases: &[(&str, &str)]) {
    let text = cases.iter().map(|(line, _)| *line).collect::<Vec<_>>().join("\n");
    let names = Document::new(language, &text).names();
    for ((line, expected), names) in cases.iter().zip(&names) {
        assert_eq!(names, expected, "{language}: {line}");
    }
}

/// The channels of a color, 0 to 255.
fn channels(color: Hsla) -> [u8; 3] {
    let color = Rgba::from(color);
    [color.r, color.g, color.b].map(|channel| (channel * 255.).round() as u8)
}

#[test]
fn the_default_spectrum_is_the_one_of_the_settings_page() {
    let expected: [u32; 21] = [
        0x529D52, 0x689458, 0x8E5C1D, 0x9F824E, 0xA8796A, 0xBE7070, 0xA47171, 0xA16964, 0x797135, 0x2D766D, 0x3D7676, //
        0x3D876C, 0x5BA944, 0x9C9867, 0xA49271, 0xBE9970, 0xB78B72, 0xB17D75, 0xAA6E77, 0xA4607A, 0x9D527C,
    ];
    assert_eq!(spectrum().0.iter().map(|color| channels(*color)).collect::<Vec<_>>(), expected.map(|color| [(color >> 16) as u8, (color >> 8) as u8, color as u8]));
}

#[test]
fn the_default_stops_are_those_of_the_extension() {
    let manifest: serde_json::Value = serde_json::from_str(include_str!("../../../../../port/extensions/islands/package.json")).unwrap();
    let colors = &manifest["contributes"]["configuration"]["properties"]["rscode.semanticHighlighting.colors"]["default"];
    assert_eq!(*colors, serde_json::json!(STOPS));
    assert_eq!(STOPS.map(|hex| Rgba::try_from(hex).unwrap()), DEFAULT_STOPS.map(rgb));
}

#[test]
fn every_default_color_is_readable_on_the_editor_background() {
    let luminance = |color: [u8; 3]| {
        let linear = |channel: u8| match channel as f64 / 255. {
            value if value <= 0.04045 => value / 12.92,
            value => ((value + 0.055) / 1.055).powf(2.4),
        };
        0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2])
    };
    let background = luminance([0x19, 0x1A, 0x1C]);
    let contrast = |color: &Hsla| (luminance(channels(*color)) + 0.05) / (background + 0.05);
    let lowest = spectrum().0.iter().map(contrast).fold(f64::INFINITY, f64::min);
    assert!(lowest >= 3., "{lowest}");
}

#[test]
fn other_stops_have_four_linear_blends_between_them() {
    let custom = Spectrum::new(&[rgb(0x000000), rgb(0xFF0000), rgb(0xFF00FF)]);
    let expected = [[0, 0, 0], [51, 0, 0], [102, 0, 0], [153, 0, 0], [204, 0, 0], [255, 0, 0], [255, 0, 51], [255, 0, 102], [255, 0, 153], [255, 0, 204], [255, 0, 255]];
    assert_eq!(custom.0.iter().map(|color| channels(*color)).collect::<Vec<_>>(), expected);
    // One other stop and none of the sampled colors is used.
    let mut stops = DEFAULT_STOPS.map(rgb);
    stops[4] = rgb(0x9D527D);
    assert_eq!(channels(Spectrum::new(&stops).0[2]), [0x7D, 0x8B, 0x5E]);
    assert_eq!(custom.color(11), None);
    assert_eq!(Spectrum::new(&[]).len(), 0);
}

#[test]
fn names_of_one_function_share_a_color_only_when_the_spectrum_is_used_up() {
    let names: Vec<u64> = (0..30).map(|index| hash(&format!("name{index}"))).collect();
    let colors = FunctionColors::assign(0, &names, None, 21).colors;
    assert_eq!(colors[..21].iter().map(|(_, color)| color).collect::<HashSet<_>>().len(), 21);
    assert_eq!(colors[21..].iter().map(|(_, color)| color).collect::<HashSet<_>>().len(), 9);
    assert_eq!(colors[0].1 as u64, names[0] % 21, "the first has its hash's color");
    for count in 1..=46 {
        assert_eq!(FunctionColors::assign(0, &names, None, count).colors.len(), 30, "a step that reaches all of {count} colors");
    }
}

#[test]
fn python_colors_parameters_and_variables() {
    check(
        "python",
        &[
            ("import json, os.path as osp", ""),
            ("from flask import Flask, request as req", ""),
            ("REQUEST_COUNT = Counter('n', labels=[osp])", "REQUEST_COUNT"),
            ("def handler(a, b=REQUEST_COUNT, *args, c: int = 2, d: a, **kwargs) -> a:", "a b REQUEST_COUNT args c d kwargs"),
            ("    form = request.form.to_dict(a)", "form a"),
            ("    log(form, endpoint=req.path, form=form)", "form form"),
            ("    a.b = c[d] = json", "a c d"),
            ("    n: a = 3", "n a"),
            ("    total += n", "total n"),
            ("    for i, (j, *k) in args: print(i, j, k)", "i j k args i j k"),
            ("    with open(a) as fh, g() as (m, o): fh.read(m, o)", "a fh m o fh m o"),
            ("    try: pass", ""),
            ("    except ValueError as e: raise e", "e e"),
            ("    if (w := 10) > 5: w", "w w"),
            ("    f'{w!r:>{n}} {total=} {{w}}'", "w n total"),
            ("    [q, *r] = [x for x in args if x and w]", "q r x x args x w"),
            ("    lambda u, *v, t=a: u + v + t", "u v t a u v t"),
            ("    handler, Flask, len, __name__", ""),
            ("print(REQUEST_COUNT, a)", "REQUEST_COUNT"),
        ],
    );
}

#[test]
fn python_names_resolve_by_its_scopes() {
    check(
        "python",
        &[
            ("total = 0", "total"),
            ("class Model(Base, metaclass=total):", "total"),
            ("    total = field = 1", ""),
            ("    def method(self, field, date: date = field):", "field date"),
            ("        self.field = field", "field"),
            ("        return total, lambda: self", "total"),
            ("    @classmethod", ""),
            ("    def make(cls): return cls(field)", ""),
            ("def count():", ""),
            ("    global total, created", "total created"),
            ("    created = total", "created total"),
            ("    inner_value = 1", "inner_value"),
            ("    def inner():", ""),
            ("        nonlocal inner_value", "inner_value"),
            ("        inner_value = late", "inner_value late"),
            ("    late = inner", "late"),
            ("created", "created"),
            ("@total.route(total)", "total"),
            ("def generic[T](x: T): return T, x", "x x"),
        ],
    );
    // One variable of the module, whatever function it is in.
    let document = Document::new("python", "total = 0\ndef f():\n    global total\n    total = 1\ndef g(total): pass");
    assert_eq!(document.color(0, "total"), document.color(3, "total"));
}

#[test]
fn python_binds_the_names_of_match_patterns() {
    check(
        "python",
        &[
            ("def f(command):", "command"),
            ("    match command:", "command"),
            ("        case [a, *rest] if a: rest", "a rest a rest"),
            ("        case {'k': v, **kw}: v, kw", "v kw v kw"),
            ("        case Point(x=px) as pt: px, pt, x", "px pt px pt"),
            ("        case Color.RED | 'x' | _: pass", ""),
            ("        case other: other", "other other"),
        ],
    );
}

const JAVASCRIPT_CASES: &[(&str, &str)] = &[
    ("import D, { a as b } from 'm'; import * as ns from 'n';", ""),
    ("const a = D(b, ns.x);", "a"),
    ("function f(p, { q, r: s, t = p, ...u }, [v, , w] = [], ...y) { return arguments, q, s, r, t, u, v, w, y; }", "p q s t p u v w y q s t u v w y"),
    ("const g = async z => z.a, h = (i) => { i.p; }; g(h, f);", "z z i i"),
    ("function hoisted() { if (late) { var late = 1; let block; } return late + block; }", "late late block late"),
    ("for (const m of a) { m; } for (var n in a) ; n;", "m a m n a n"),
    ("for (let i = 0; i < 1; i++) { i; } i;", "i i i i"),
    ("try { } catch (e) { e; } try { } catch ({ message }) { message; } e;", "e e message message"),
    ("let aa, bb; [aa, { bb, cc: aa, dd = aa }] = a;", "aa bb aa bb aa aa a"),
    ("const obj = { f, a, key: a, m(a1) { return this.a + a1; }, [a]: 1 };", "obj a a a1 a1 a"),
    ("class A extends a { x = a; constructor(c1) { super(c1); this.c1 = c1; } } new A();", "a a c1 c1 c1"),
    ("label: while (a) { break label; }", "a"),
    ("a.b.c?.d; `x${a}y`; undefined; console.log(a);", "a a a"),
    ("const named = function inner(x) { inner(x); };", "x x"),
    ("const el = <div a={a} {...obj}>{a}<Foo/></div>;", "el a obj a"),
    ("{ const a = 1; { a; } } export { a as z };", "a a a"),
];

#[test]
fn javascript_colors_parameters_and_variables() {
    check("javascript", JAVASCRIPT_CASES);
}

#[test]
fn tsx_colors_what_javascript_does() {
    check("typescriptreact", JAVASCRIPT_CASES);
}

#[test]
fn typescript_leaves_types_alone() {
    check(
        "typescript",
        &[
            ("import type { T } from 'm'; import fs = require('fs'); fs;", ""),
            ("type Pair = [first: number, second?: T]; interface I { x: T; [key: string]: T }", ""),
            ("function f<T>(this: T, p: number, q?: T, ...r: T[]): p is string { const t = p as T; return t!; }", "p q r p t p t"),
            ("class A { #p = 1; constructor(private c1: T, readonly d1 = 2) { c1; } static { let s1; } }", "c1 d1 c1 s1"),
            ("enum E { One = 1, Two = One } E.One;", ""),
            ("namespace N { export const inner: typeof f = 1; inner; } inner;", "inner inner"),
            ("declare function decl(a3: number): void; type Fn = (arg: T) => void;", "a3 arg"),
            ("abstract class B { abstract m(p: T): void; get z(): T { return this.p } }", "p"),
            ("switch (1) { case 1: let sw: N.Q = 2; sw; }", "sw sw"),
        ],
    );
}

#[test]
fn rust_colors_parameters_and_variables() {
    check(
        "rust",
        &[
            ("use a::{b, c as d}; const K: u32 = 1; static S: u32 = K;", ""),
            ("fn f<T, const N: usize>(a: u32, mut b: T, (c, d): (u8, u8), &e: &u8) -> u8 { let x = a; let x = x + 1; K + N + b + c + d + e }", "a b c d e x a x x b c d e"),
            ("impl Foo { fn m(&self, p: u8) -> Self { self.p = p; Self::g(p); Foo { p, q: p, ..self } } }", "p p p p p"),
            ("fn closures(v: u8) { let add = |a, b: u8, &(c, d)| a + b + c + d + v; add(1) }", "v add a b c d a b c d v add"),
            ("fn g(v: Option<u8>) { match v {", "v v"),
            ("    Some(x) if x > 1 => x,", "x x x"),
            ("    Foo { a, b: c, ref mut d, .. } => a + c + d,", "a c d a c d"),
            ("    n @ 1..=5 | (n, None) => n, A::B | CONST => 0,", "n n n"),
            ("    [first, rest @ ..] => first + rest,", "first rest first rest"),
            ("    ref z if let Some(q) = z => q,", "z q z q"),
            ("} if let Some(y) = v && let Z(w) = y { y + w } else { w }", "y v w y y w"),
            ("while let Some(i) = v { i; } let Some(u) = v else { return }; u; i }", "i v i u v u"),
            ("fn calls() { let config = config(); for item in item() { item } config.item; a::config }", "config item item config"),
            ("fn macros(a: u8, b: u8) { println!(\"{}\", a, a.b, b::a, c = b); let l = 'b: loop { break 'b a }; matches!(1..a, b) }", "a b a a b l a a b"),
            ("trait Q { fn z(a: u8); } type F = fn(a: u8) -> u8; enum V { a(u8) }", "a a"),
        ],
    );
}

#[test]
fn a_shadowing_name_keeps_the_color_of_its_function() {
    let document = Document::new("rust", "fn f(x: u8) { let x = x; { let x = 1; x } }\nfn g(y: u8, x: u8) {}");
    let colors: HashSet<u8> = document.line(0).iter().map(|(_, color)| *color).collect();
    assert_eq!(colors.len(), 1);
    let document = Document::new("python", "x = 1\ndef f(x): return x\nx");
    assert_eq!(document.color(0, "x"), document.color(2, "x"));
    assert_eq!(document.line(1)[0], document.line(1)[1]);
}

#[test]
fn the_names_of_a_function_get_colors_of_their_own() {
    let names: Vec<String> = (0..20).map(|index| format!("value_{index}")).collect();
    let document = Document::new("python", &format!("def f({}): pass", names.join(", ")));
    assert_eq!(document.line(0).iter().map(|(_, color)| *color).collect::<HashSet<u8>>().len(), 20);
}

#[test]
fn colors_stay_through_edits_of_other_lines() {
    let body = |name: &str| format!("def {name}(request):\n    form = request\n    args = form\n    latency = args\n    return latency\n");
    let mut document = Document::new("python", &format!("{}{}", body("first"), body("second")));
    let colors = |document: &Document, from: usize| -> HashMap<String, u8> { (from..from + 5).flat_map(|line| document.line(line)).map(|(name, color)| (name.to_owned(), color)).collect() };
    let (first, second) = (colors(&document, 0), colors(&document, 5));
    // New names above take no color in use, in this function or the other.
    for index in 0..12 {
        document.edit((1, 0), (1, 0), &format!("    added_{index} = 1\n"));
        document.analyze();
        let now = colors(&document, 1 + index);
        assert!(first.iter().filter(|(name, _)| *name != "request").all(|(name, color)| now[name] == *color), "after {index} new names");
    }
    assert_eq!(colors(&document, 17), second);
    document.edit((0, 0), (0, 0), "import os\n\n");
    document.analyze();
    assert_eq!(document.color(2, "request"), first["request"]);
    assert_eq!(colors(&document, 19), second);
}

#[test]
fn edits_move_the_colors_until_the_next_analysis() {
    let mut document = Document::new("python", "def f(form, args):\n    body = form\n    return body, args");
    let (form, args, body) = (document.color(0, "form"), document.color(0, "args"), document.color(1, "body"));
    document.edit((0, 10), (0, 10), "s");
    assert_eq!(document.line(0), [("forms", form), ("args", args)], "typed at the end of a name");
    document.edit((0, 13), (0, 13), "x");
    assert_eq!(document.line(0), [("forms", form), ("xargs", args)], "and at its start");
    document.edit((0, 7), (0, 9), "");
    assert_eq!(document.line(0), [("fms", form), ("xargs", args)]);
    document.edit((1, 0), (1, 0), "    # ü😀\n\n");
    assert_eq!(document.names(), ["fms xargs", "", "", "body form", "body args"]);
    document.edit((3, 6), (4, 13), "");
    assert_eq!(document.lines[3], "    body, args");
    assert_eq!(document.line(3).last(), Some(&("args", args)));
    assert_eq!(document.line(3)[0].1, body);
    document.edit((3, 0), (3, 14), "");
    assert_eq!(document.line(3), []);
    document.analyze();
    assert_eq!(document.names(), ["fms xargs", "", "", ""]);
}

#[test]
fn the_mirror_follows_wide_characters_and_line_breaks() {
    let mut document = Document::new("python", "def f(ключ):\n    '😀', ключ\n");
    document.edit((1, 4), (1, 4), "'😀', ключ; ");
    document.edit((2, 0), (2, 0), "    имя = ключ\n    имя");
    document.analyze();
    assert_eq!(document.names(), ["ключ", "ключ ключ", "имя ключ", "имя"]);
    let fresh = Document::new("python", &document.lines.join("\n"));
    assert_eq!(fresh.names(), document.names());
}

#[test]
fn a_line_is_drawn_with_its_tabs_expanded() {
    let document = Document::new("python", "def f(a):\n\tb = '😀\t', a");
    let line = &document.lines[1];
    let drawn = document.rainbow.lines.drawn(1, line, 4);
    let expanded = crate::editor::expand_tabs(line, 4);
    assert_eq!(drawn.iter().map(|(range, _)| &expanded[range.clone()]).collect::<Vec<_>>(), ["b", "a"]);
}

/// The open bracket takes the rest of the file into one error.
#[test]
fn a_broken_line_leaves_the_rest_colored() {
    let mut document = Document::new("python", "top = 1\ndef f(a):\n    b = a\n    \n    return b\ndef g(c, d):\n    return c + d + top");
    let before: Vec<Vec<(String, u8)>> = (0..7).map(|line| document.line(line).into_iter().map(|(name, color)| (name.to_owned(), color)).collect()).collect();
    let others = |document: &Document| (0..7).filter(|line| *line != 3).all(|line| document.line(line).into_iter().map(|(name, color)| (name.to_owned(), color)).eq(before[line].iter().cloned()));
    document.edit((3, 4), (3, 4), "b = foo(a,");
    assert!(others(&document));
    document.analyze();
    assert!(others(&document), "{:?}", document.names());
    document.edit((3, 14), (3, 14), " top)");
    document.analyze();
    assert!(others(&document), "{:?}", document.names());
    assert_eq!(document.names()[3], "b a top");
}

#[test]
fn a_chain_as_long_as_a_file_is_read_without_recursion() {
    let document = Document::new("python", &format!("def f(a): return a{}", " + a".repeat(20_000)));
    assert_eq!(document.line(0).len(), 20_002);
}

/// Main thread time per keystroke with the colors on and off, the background's apart. Run in release:
/// `cargo gc test --release -p app -- --ignored typing_latency_with_rainbow_colors --nocapture --test-threads=1`.
#[test]
#[ignore = "a release build and a quiet machine"]
fn typing_latency_with_rainbow_colors() {
    use std::time::Instant;
    let app_root = std::path::Path::new(env!("VSCODE_SRC"));
    let source = std::fs::read_to_string(app_root.join("src/vs/editor/common/model/textModel.ts")).unwrap();
    let text = source.repeat(50_000_usize.div_ceil(source.lines().count()));
    let path = std::env::temp_dir().join(format!("rscode-rainbow-latency-{}.ts", std::process::id()));
    std::fs::write(&path, &text).unwrap();
    let languages = crate::languages::Languages::new(&[]);
    let document = crate::editor::TextDocument::read(&path, &languages, &crate::default_settings().lock().unwrap()).unwrap();
    std::fs::remove_file(&path).unwrap();
    let mut group = crate::editor::EditorGroup::default();
    group.open(document, false);
    let editor = group.active_mut().unwrap();
    for on in [false, true] {
        if on {
            let start = Instant::now();
            let rainbow = {
                let document = editor.document();
                ModelRainbow::for_language("typescript", &document.lines, 21).unwrap()
            };
            editor.model.borrow_mut().rainbow = Some(rainbow);
            let copied = start.elapsed();
            let start = Instant::now();
            let job = editor.model.borrow_mut().rainbow.as_mut().unwrap().next_job();
            let result = job.run();
            assert!(editor.model.borrow_mut().rainbow.as_mut().unwrap().accept(result).is_ok());
            eprintln!("{} lines: copied in {copied:?}, analyzed in {:?}", editor.document().lines.len(), start.elapsed());
        }
        for line in [100, 25_000, 49_000] {
            editor.move_to(crate::editor::Position::new(line, 0), false);
            let (mut main, mut background) = (Vec::new(), Vec::new());
            for column in 0..41 {
                let start = Instant::now();
                editor.type_text(if column == 20 { "\n" } else { "x" }).unwrap();
                if on {
                    let model = editor.text_model();
                    let rainbow = model.rainbow.as_ref().unwrap();
                    for index in line - 30..line + 30 {
                        std::hint::black_box(rainbow.lines.drawn(index, &model.document.lines[index], 4));
                    }
                }
                let typed = start.elapsed();
                if on {
                    let job = editor.model.borrow_mut().rainbow.as_mut().unwrap().next_job();
                    let start = Instant::now();
                    let result = job.run();
                    background.push(start.elapsed());
                    let start = Instant::now();
                    let retired = editor.model.borrow_mut().rainbow.as_mut().unwrap().accept(result);
                    main.push(typed + start.elapsed());
                    drop(retired);
                } else {
                    main.push(typed);
                }
            }
            main.sort();
            background.sort();
            eprintln!("rainbow {on}, line {line}: main median {:?}, p95 {:?}; background p95 {:?}", main[20], main[38], background.get(38));
            assert!(main[38].as_secs_f64() < 0.016, "the gate is 16 ms");
        }
    }
}
