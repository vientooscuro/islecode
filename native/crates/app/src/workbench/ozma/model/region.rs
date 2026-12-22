//! How a place writes dates and numbers. OzmaCRM's App.vue takes the instance's `language`, else the browser's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(in crate::workbench::ozma) struct Region {
    pub date: &'static str,
    pub half_day: bool,
    pub group: char,
    pub decimal: char,
}

const SPACE: char = '\u{a0}';

impl Region {
    /// `locale` is a language with or without a region: `ru`, `en-GB`, `en_RU@currency=RUB`.
    pub fn of(locale: &str) -> Self {
        let mut parts = locale.split('@').next().unwrap_or_default().split(['-', '_']);
        let language = parts.next().unwrap_or("en").to_ascii_lowercase();
        // System Settings can pair a language with the formats of another country: `en_US@rg=ruzzzz`, `en-US-u-rg-ruzzzz`.
        let formats = locale.split_once("rg=").or_else(|| locale.split_once("-rg-")).and_then(|(_, code)| code.get(..2));
        let region = formats.or_else(|| parts.find(|part| part.len() == 2)).map(str::to_ascii_uppercase);
        let region = region.as_deref().unwrap_or(match language.as_str() {
            "en" => "US",
            "es" => "ES",
            "fr" => "FR",
            "pt" => "BR",
            "it" => "IT",
            "de" => "DE",
            "zh" => "CN",
            "ja" => "JP",
            "ko" => "KR",
            "tr" => "TR",
            _ => "",
        });
        let (date, group, decimal) = match region {
            "US" | "PH" => ("%m/%d/%Y", ',', '.'),
            "GB" | "IE" | "AU" | "NZ" | "IN" | "HK" | "SG" | "MX" => ("%d/%m/%Y", ',', '.'),
            "CA" => ("%Y-%m-%d", ',', '.'),
            "CN" | "JP" | "TW" => ("%Y/%m/%d", ',', '.'),
            "KR" => ("%Y.%m.%d", ',', '.'),
            "ES" | "BR" | "IT" | "PT" | "AR" | "GR" | "VN" => ("%d/%m/%Y", '.', ','),
            "FR" | "BE" => ("%d/%m/%Y", SPACE, ','),
            "DE" | "AT" | "TR" | "DK" | "RO" | "RS" | "SI" | "HR" => ("%d.%m.%Y", '.', ','),
            "CH" => ("%d.%m.%Y", '’', '.'),
            "SE" | "LT" => ("%Y-%m-%d", SPACE, ','),
            "NL" => ("%d-%m-%Y", '.', ','),
            _ => ("%d.%m.%Y", SPACE, ','),
        };
        Self { date, half_day: matches!(region, "US" | "PH" | "AU" | "NZ" | "IN" | "CA"), group, decimal }
    }

    /// The digits of a number written this way, for a parser that knows only the point.
    /// None when the text has another shape, for example a number copied from code.
    pub fn plain(self, text: &str) -> Option<String> {
        let text = text.trim();
        let (sign, digits) = match text.strip_prefix(['-', '−']) {
            Some(rest) => ("-", rest),
            None => ("", text.strip_prefix('+').unwrap_or(text)),
        };
        let (whole, fraction) = digits.split_once(self.decimal).map_or((digits, None), |(whole, fraction)| (whole, Some(fraction)));
        let number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
        if fraction.is_some_and(|part| !number(part)) {
            return None;
        }
        let between = |c: char| if self.group == SPACE { matches!(c, ' ' | SPACE | '\u{2009}' | '\u{202f}') } else { c == self.group };
        let mut groups = whole.split(between);
        let first = groups.next()?;
        if !number(first) || whole.contains(between) && (first.len() > 3 || !groups.all(|part| part.len() == 3 && number(part))) {
            return None;
        }
        Some(format!("{sign}{}{}{}", whole.replace(between, ""), if fraction.is_some() { "." } else { "" }, fraction.unwrap_or_default()))
    }

    /// `number_format`: `ru` and `en` are fixed, `auto` follows the reader.
    pub fn for_number(self, style: &str) -> Option<Self> {
        match style.to_ascii_lowercase().as_str() {
            "auto" => Some(self),
            "ru" => Some(Self::of("ru")),
            "en" => Some(Self::of("en")),
            _ => None,
        }
    }
}

#[cfg(test)]
#[test]
fn a_region_wins_over_the_language_of_the_interface() {
    let date = |locale| Region::of(locale).date;
    assert_eq!([date("en"), date("en-US"), date("en_GB"), date("en_RU"), date("ru"), date("zh-Hans_CN")],
        ["%m/%d/%Y", "%m/%d/%Y", "%d/%m/%Y", "%d.%m.%Y", "%d.%m.%Y", "%Y/%m/%d"]);
    for locale in ["en_US@rg=ruzzzz", "en-US-u-rg-ruzzzz", "en_US@currency=RUB;rg=ruzzzz"] {
        assert_eq!(Region::of(locale), Region::of("ru"), "{locale}");
    }
    assert_eq!((Region::of("en_RU").group, Region::of("en_RU").decimal, Region::of("en_RU").half_day), (SPACE, ',', false));
    assert_eq!(Region::of("ru").for_number("EN"), Some(Region::of("en-US")));
    assert_eq!(Region::of("de").for_number("auto").unwrap().group, '.');
}

#[cfg(test)]
#[test]
fn a_shown_number_reads_back_and_a_raw_one_is_left_alone() {
    for (locale, text, plain) in [
        ("ru", "1 250 000,5", Some("1250000.5")), ("ru", "1\u{a0}250,50", Some("1250.50")), ("ru", "−6,5", Some("-6.5")), ("ru", "1250000.5", None),
        ("en", "1,250.5", Some("1250.5")), ("en", "1,25", None), ("de", "1.250", Some("1250")), ("de", "1.25", None), ("de", "1.250,5", Some("1250.5")),
        ("ru", "12 50", None), ("ru", "6,", None), ("ru", "", None), ("ru", "1e5", None),
    ] {
        assert_eq!(Region::of(locale).plain(text).as_deref(), plain, "{locale} {text}");
    }
}
