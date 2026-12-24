use super::break_all;

#[test]
fn a_detail_breaks_anywhere_unless_it_has_indented_lines() {
    assert_eq!(break_all("function matchMedia(query: string): MediaQueryList", 41), ["function matchMedia(query: string): Media", "QueryList"]);
    assert_eq!(break_all("abc  def", 3), ["abc", "def"]);
    assert_eq!(break_all("type A = {\n    a: 1\n}", 5), ["type A = {", "    a: 1", "}"]);
}

#[test]
fn a_methods_parameters_are_dimmed_around_the_matches() {
    use gpui::HighlightStyle;
    let label = "track(for: Mask)";
    assert_eq!(super::parameter_list(0, label), Some(5..16));
    assert_eq!(super::parameter_list(4, label), None);
    assert_eq!(super::parameter_list(0, "track"), None);
    let mut styles = vec![(0..2, HighlightStyle::default()), (6..9, HighlightStyle::default())];
    super::dim_parameters(&mut styles, 5..16);
    let ranges: Vec<_> = styles.iter().map(|(range, style)| (range.clone(), style.fade_out.is_some())).collect();
    assert_eq!(ranges, [(0..2, false), (5..6, true), (6..9, false), (9..16, true)]);
}
