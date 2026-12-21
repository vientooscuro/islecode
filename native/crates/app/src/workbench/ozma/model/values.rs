//! OzmaCRM values.ts::valueFromRaw and serializeValue. Typed controls, filters,
//! clipboard and CSV share the same checks before a number crosses the JS host.
use super::display;
use serde_json::Value;

// The driver transports JSON numbers through JavaScript. Compare the decimal
// significand and scale so a rounded fraction cannot become a different ID.
fn exact_number(input: &str) -> Option<String> {
    fn parts(text: &str) -> Option<(u64, i32)> {
        let text = text.strip_prefix(['+', '-']).unwrap_or(text);
        let (mantissa, power) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let digits = format!("{whole}{fraction}");
        let significant = digits.trim_end_matches('0');
        if significant.is_empty() {
            return Some((0, 0));
        }
        let scale = power.parse::<i32>().ok()?.checked_sub(fraction.len() as i32)?
            .checked_add((digits.len() - significant.len()) as i32)?;
        Some((significant.trim_start_matches('0').parse().ok()?, scale))
    }
    let number = input.parse::<f64>().ok().filter(|n| n.is_finite())?;
    let wire = number.to_string();
    (parts(input)? == parts(&wire)?).then_some(wire)
}

// OzmaCRM accepts milliseconds and ISO durations. The OzmaDB JSON converter
// uses NodaTime's round-trip period, with signed components and s/t/n suffixes.
// PostgreSQL stores months, days and microseconds separately.
struct Interval {
    months: i32,
    days: i32,
    micros: i64,
}

impl Interval {
    const SECOND: i64 = 1_000_000;
    const MINUTE: i64 = 60 * Self::SECOND;
    const HOUR: i64 = 60 * Self::MINUTE;
    const DAY: i64 = 24 * Self::HOUR;

    fn parse(input: &str) -> Option<Self> {
        static PERIOD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^P(?:([+-]?[0-9]+(?:[.,][0-9]+)?)Y)?(?:([+-]?[0-9]+(?:[.,][0-9]+)?)M)?",
                r"(?:([+-]?[0-9]+(?:[.,][0-9]+)?)W)?(?:([+-]?[0-9]+(?:[.,][0-9]+)?)D)?",
                r"(?:T(?:([+-]?[0-9]+(?:[.,][0-9]+)?)H)?(?:([+-]?[0-9]+(?:[.,][0-9]+)?)M)?",
                r"(?:([+-]?[0-9]+(?:[.,][0-9]+)?)S)?(?:([+-]?[0-9]+)s)?(?:([+-]?[0-9]+)t)?(?:([+-]?[0-9]+)n)?)?$"
            )).unwrap()
        });
        static CLOCK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"^(?:([0-9]+)[. ])?([0-9]+):([0-5][0-9])(?::([0-5][0-9](?:[.,][0-9]+)?))?$").unwrap()
        });
        if let Some(number) = exact_number(input) {
            let (whole, part) = number.split_once('.').unwrap_or((&number, ""));
            if part.len() > 3 {
                return None;
            }
            let fraction: i64 = format!("{part:0<3}").parse().ok()?;
            let micros = whole.parse::<i64>().ok()?.checked_mul(1000)?
                .checked_add(if number.starts_with('-') { -fraction } else { fraction })?;
            return Some(Self { months: 0, days: 0, micros });
        }
        let negative = input.starts_with('-');
        let mut text = input.strip_prefix(['-', '+']).unwrap_or(input);
        let clock;
        if let Some(parts) = CLOCK.captures(text) {
            clock = format!("P{}DT{}H{}M{}S", parts.get(1).map_or("0", |m| m.as_str()), &parts[2], &parts[3], parts.get(4).map_or("0", |m| m.as_str()));
            text = &clock;
        }
        if text.ends_with(['P', 'T']) || negative && text.contains(['-', '+']) {
            return None;
        }
        let parts = PERIOD.captures(text)?;
        let mut fractional = false;
        // Scale before dividing. No partial month or sub-microsecond may
        // silently disappear when the host converts a typed value.
        let mut unit = |index: usize, factor: i64| -> Option<i128> {
            let Some(part) = parts.get(index) else { return Some(0) };
            let part = part.as_str();
            let (integer, frac) = part.split_once(['.', ',']).unwrap_or((part, ""));
            let frac = frac.trim_end_matches('0');
            let n = format!("{integer}{frac}").parse::<i128>().ok()?;
            if fractional && n != 0 {
                return None;
            }
            fractional |= !frac.is_empty();
            let scale = 10_i128.checked_pow(frac.len().try_into().ok()?)?;
            let value = n.checked_mul(i128::from(factor))?.checked_mul(if negative { -1 } else { 1 })?;
            (value % scale == 0).then_some(value / scale)
        };
        let months = unit(1, 12)?.checked_add(unit(2, 1)?)?;
        let day = i128::from(Self::DAY);
        let calendar = unit(3, 7 * Self::DAY)?.checked_add(unit(4, Self::DAY)?)?;
        let time = unit(5, Self::HOUR)?.checked_add(unit(6, Self::MINUTE)?)?.checked_add(unit(7, Self::SECOND)?)?;
        let nanos = unit(8, 1_000_000)?.checked_add(unit(9, 100)?)?.checked_add(unit(10, 1)?)?;
        if nanos % 1000 != 0 {
            return None;
        }
        Some(Self {
            months: months.try_into().ok()?,
            days: (calendar / day).try_into().ok()?,
            micros: (calendar % day).checked_add(time)?.checked_add(nanos / 1000)?.try_into().ok()?,
        })
    }

    fn text(&self, wire: bool) -> String {
        use std::fmt::Write;
        let months = i64::from(self.months);
        let days = i64::from(self.days);
        let time = self.micros;
        if months == 0 && days == 0 && time == 0 {
            return "P0D".into();
        }
        let negative = !wire && months <= 0 && days <= 0 && time <= 0;
        let mut out = String::from(if negative { "-P" } else { "P" });
        let scale = if negative { -1 } else { 1 };
        for (amount, unit) in [(months / 12, 'Y'), (months % 12, 'M'), (days, 'D')] {
            if amount != 0 {
                let _ = write!(out, "{}{unit}", amount * scale);
            }
        }
        if time != 0 {
            out.push('T');
            for (amount, unit) in [(time / Self::HOUR, 'H'), (time / Self::MINUTE % 60, 'M')] {
                if amount != 0 {
                    let _ = write!(out, "{}{unit}", amount * scale);
                }
            }
            let seconds = time / Self::SECOND % 60;
            if wire {
                for (amount, unit) in [(seconds, 'S'), (time / 1000 % 1000, 's'), (time % 1000 * 1000, 'n')] {
                    if amount != 0 {
                        let _ = write!(out, "{amount}{unit}");
                    }
                }
            } else if time % Self::MINUTE != 0 {
                if time < 0 && !negative {
                    out.push('-');
                }
                let _ = write!(out, "{}", seconds.abs());
                if time % Self::SECOND != 0 {
                    out.push_str(format!(".{:06}", (time % Self::SECOND).abs()).trim_end_matches('0'));
                }
                out.push('S');
            }
        }
        out
    }
}

pub(in crate::workbench::ozma) fn interval_text(value: &Value) -> String {
    value.as_str().and_then(Interval::parse).map_or_else(|| display(value), |interval| interval.text(false))
}

pub(super) fn same_value(kind: &Value, a: &Value, b: &Value) -> bool {
    let decimal = |a: &Value, b: &Value| {
        a == b || matches!((a.as_f64(), b.as_f64()), (Some(x), Some(y)) if x == y && x.abs() <= 9_007_199_254_740_991.)
    };
    if kind["type"] == "decimal" {
        return decimal(a, b);
    }
    if kind["type"] == "array" && kind["subtype"]["type"] == "decimal"
        && let (Some(a), Some(b)) = (a.as_array(), b.as_array())
    {
        return a.len() == b.len() && a.iter().zip(b).all(|(x, y)| decimal(x, y));
    }
    a == b
}

fn valid_uuid(input: &str) -> bool {
    matches!(input.len(), 32 | 36) && input.bytes().enumerate().all(|(pos, byte)| {
        if input.len() == 36 && matches!(pos, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    })
}

// A Value has already lost the original number spelling. Let serde_json
// delimit each token, including escaped strings, before checking the JS wire.
fn check_json_numbers(mut input: &str) -> Result<(), &'static str> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    while let Some(start) = input.find(|c: char| c == '"' || c == '-' || c.is_ascii_digit()) {
        let rest = &input[start..];
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<serde::de::IgnoredAny>();
        if !matches!(stream.next(), Some(Ok(_))) {
            return Err("Invalid JSON token.");
        }
        let (token, tail) = rest.split_at(stream.byte_offset());
        input = tail;
        if token.starts_with('"') {
            continue;
        }
        let wire = exact_number(token).ok_or("Imprecise JSON number.")?;
        let number = token.parse::<serde_json::Number>().ok().and_then(|n| n.as_f64()).ok_or("Invalid JSON number.")?;
        if number.abs() > MAX_SAFE_INTEGER || number.to_string() != wire {
            return Err("JSON number cannot be transferred exactly.");
        }
    }
    Ok(())
}

pub(in crate::workbench::ozma) fn parse_value(kind: &Value, input: &str) -> Result<Value, String> {
    let value = input.trim();
    match kind["type"].as_str() {
        Some("string") => Ok(input.into()),
        Some("enum") if kind["values"].as_array().is_some_and(|a| a.iter().any(|v| v == input)) => Ok(input.into()),
        Some("enum") => Err(format!("Expected one of {}", kind["values"])),
        Some("int" | "reference") => {
            let number = value.parse::<i32>().ok().or_else(|| exact_number(value)?.parse().ok());
            number.map(Value::from).ok_or_else(|| "Expected an integer or record ID.".into())
        }
        Some("decimal") => {
            let wire = exact_number(value).ok_or("Invalid or imprecise decimal number.")?;
            if let Ok(integer) = wire.parse::<i64>() {
                return Ok(integer.into());
            }
            wire.parse::<f64>().ok().and_then(serde_json::Number::from_f64)
                .map(Value::Number).ok_or_else(|| "Expected a decimal number.".into())
        }
        Some("bool") => value.to_ascii_lowercase().parse::<bool>().map(Value::from).map_err(|_| "Expected true or false.".into()),
        Some("json") => {
            check_json_numbers(input)?;
            serde_json::from_str(input).map_err(|e| e.to_string())
        }
        Some("array") => {
            check_json_numbers(input)?;
            let values = serde_json::from_str::<Vec<Value>>(input).map_err(|_| "Expected a JSON array.")?;
            let subtype = &kind["subtype"];
            if subtype["type"] == "json" {
                return Ok(Value::Array(values));
            }
            values.iter().map(|v| parse_value(subtype, &display(v))).collect::<Result<Vec<_>, _>>().map(Value::Array)
        }
        Some("date") => chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map(|_| Value::from(value))
            .map_err(|_| "Expected YYYY-MM-DD.".into()),
        Some("datetime") => chrono::DateTime::parse_from_rfc3339(value)
            .map(|_| Value::from(value))
            .map_err(|_| "Expected an ISO date and time with a time zone.".into()),
        Some("localdatetime") => chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
            .map(|_| Value::from(value))
            .map_err(|_| "Expected a local date and time without a UTC offset.".into()),
        Some("uuid") => valid_uuid(value).then(|| Value::from(value)).ok_or_else(|| "Invalid UUID.".into()),
        Some("interval") => Interval::parse(value).map(|period| Value::from(period.text(true))).ok_or_else(|| "Invalid or imprecise duration.".into()),
        _ => Err("Unsupported field type.".into()),
    }
}
