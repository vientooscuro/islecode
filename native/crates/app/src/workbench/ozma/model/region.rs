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
        let region = parts.find(|part| part.len() == 2).map(str::to_ascii_uppercase);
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
    assert_eq!((Region::of("en_RU").group, Region::of("en_RU").decimal, Region::of("en_RU").half_day), (SPACE, ',', false));
    assert_eq!(Region::of("ru").for_number("EN"), Some(Region::of("en-US")));
    assert_eq!(Region::of("de").for_number("auto").unwrap().group, '.');
}
