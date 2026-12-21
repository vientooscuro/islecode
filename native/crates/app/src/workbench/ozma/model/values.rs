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

// values.ts::serializeValue uses moment.duration().toISOString(). Milliseconds
// stay in the time component, while ISO weeks and years are calendar units.
fn interval(input: &str) -> Option<String> {
    use std::fmt::Write;
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^-?P(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)W)?(?:([0-9]+)D)?",
            r"(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)(?:[.,]([0-9]{1,3}))?S)?)?$"
        )).unwrap()
    });
    let (months, days, ms) = if let Some(number) = exact_number(input) {
        (0, 0, number.parse::<i64>().ok()?.unsigned_abs())
    } else {
        let parts = ISO.captures(input)?;
        if input.ends_with(['P', 'T']) {
            return None;
        }
        let unit = |i: usize| parts.get(i).map_or("0", |part| part.as_str()).parse::<u64>().ok();
        let months = unit(1)?.checked_mul(12)?.checked_add(unit(2)?)?;
        let days = unit(3)?.checked_mul(7)?.checked_add(unit(4)?)?;
        let fraction = parts.get(8).map_or("0", |part| part.as_str());
        let seconds = unit(5)?.checked_mul(60)?.checked_add(unit(6)?)?.checked_mul(60)?.checked_add(unit(7)?)?;
        let ms = seconds.checked_mul(1000)?.checked_add(format!("{fraction:0<3}").parse().ok()?)?;
        (months, days, ms)
    };
    if months == 0 && days == 0 && ms == 0 {
        return Some("P0D".into());
    }
    let mut out = String::from(if input.starts_with('-') { "-P" } else { "P" });
    for (amount, unit) in [(months / 12, 'Y'), (months % 12, 'M'), (days, 'D')] {
        if amount > 0 {
            write!(out, "{amount}{unit}").ok()?;
        }
    }
    if ms > 0 {
        out.push('T');
        for (amount, unit) in [(ms / 3_600_000, 'H'), (ms / 60_000 % 60, 'M')] {
            if amount > 0 {
                write!(out, "{amount}{unit}").ok()?;
            }
        }
        if !ms.is_multiple_of(60_000) {
            write!(out, "{}", ms / 1000 % 60).ok()?;
            if !ms.is_multiple_of(1000) {
                out.push_str(format!(".{:03}", ms % 1000).trim_end_matches('0'));
            }
            out.push('S');
        }
    }
    Some(out)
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
        Some("interval") => interval(value).map(Value::from).ok_or_else(|| "Invalid duration.".into()),
        _ => Err("Unsupported field type.".into()),
    }
}
