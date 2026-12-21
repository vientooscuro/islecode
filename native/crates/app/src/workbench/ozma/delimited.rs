//! One record reader for CSV files and tab-separated clipboard text. Like
//! Go encoding/csv.Reader and Papa Parse, only a leading quote opens a field.
//! The caller bounds the input bytes. Count rows and cells before allocating.
pub(super) fn parse(mut input: &str, delimiter: char, max_rows: usize, max_cells: usize) -> Result<Vec<Vec<String>>, String> {
    if !matches!(delimiter, '\t' | ',' | ';' | '|') {
        return Err("Unsupported column separator.".into());
    }
    let mut rows = Vec::new();
    let mut cells = 0;
    while !input.is_empty() {
        if rows.len() == max_rows {
            return Err(format!("Too many rows. The limit is {max_rows}."));
        }
        let mut row = Vec::new();
        loop {
            if cells == max_cells {
                return Err(format!("Too many cells. The limit is {max_cells}."));
            }
            cells += 1;
            let (value, rest) = field(input, delimiter)
                .map_err(|error| format!("Row {}, column {}. {error}", rows.len() + 1, row.len() + 1))?;
            row.push(value);
            if let Some(next) = rest.strip_prefix(delimiter) {
                input = next;
                continue;
            }
            input = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix(['\n', '\r'])).unwrap_or(rest);
            break;
        }
        rows.push(row);
    }
    Ok(rows)
}

fn field(input: &str, delimiter: char) -> Result<(String, &str), &'static str> {
    let separators = [delimiter, '\r', '\n'];
    let Some(mut rest) = input.strip_prefix('"') else {
        let end = input.find(separators).unwrap_or(input.len());
        let (text, rest) = input.split_at(end);
        if delimiter != '\t' && text.contains('"') {
            return Err("Unexpected quote in unquoted text.");
        }
        return Ok((text.to_owned(), rest));
    };

    let mut value = String::new();
    loop {
        let (part, after) = rest.split_once('"').ok_or("Missing closing quote.")?;
        value.push_str(part);
        if let Some(next) = after.strip_prefix('"') {
            value.push('"');
            rest = next;
        } else if after.is_empty() || after.starts_with(separators) {
            return Ok((value, after));
        } else {
            return Err("Unexpected text after a closing quote.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn quoted_records_preserve_unicode_embedded_breaks_and_empty_cells() {
        let rows = parse("\"One, two\",Привет,\r\n\"a\"\"b\",\" c\r\nd \",z\n\n", ',', 3, 7).unwrap();
        assert_eq!(rows, [vec!["One, two", "Привет", ""], vec!["a\"b", " c\r\nd ", "z"], vec![""]]);
        assert!(parse("", ',', 0, 0).unwrap().is_empty());
        assert_eq!(parse("a||", '|', 1, 3).unwrap(), [vec!["a", "", ""]]);
    }

    #[test]
    fn clipboard_tsv_preserves_inline_quotes_and_quoted_tabs() {
        let rows = parse("12\" panel\t\"a\tb\"\r\n\t", '\t', 2, 4).unwrap();
        assert_eq!(rows, [vec!["12\" panel", "a\tb"], vec!["", ""]]);
    }

    #[test]
    fn malformed_and_oversized_records_are_rejected() {
        for text in ["\"missing", "\"closed\"trailing", "bare\"quote"] {
            assert!(parse(text, ';', 1, 1).is_err(), "{text}");
        }
        assert!(parse("x\ny", ';', 1, 2).is_err());
        assert!(parse("x;y\nz;", ';', 2, 3).is_err());
        assert!(parse("x;y", ';', 1, 0).is_err());
        assert!(parse("x", '"', 1, 1).is_err());
    }
}
