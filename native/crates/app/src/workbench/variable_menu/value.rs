use std::borrow::Cow;

/// A slash in a synthetic child name must not turn into a different child path or collide with it.
pub(in crate::workbench) fn component(name: &str) -> Cow<'_, str> {
    if name.contains(['/', '%']) {
        Cow::Owned(name.replace('%', "%25").replace('/', "%2F"))
    } else {
        Cow::Borrowed(name)
    }
}

fn identifier(field: &str) -> bool {
    let mut chars = field.chars();
    chars.next().is_some_and(|ch| ch == '_' || ch.is_alphabetic())
        && chars.all(|ch| ch == '_' || ch.is_alphanumeric())
}

fn index(text: &str) -> bool {
    text.strip_suffix(']').is_some_and(|number| {
        number.bytes().all(|ch| ch.is_ascii_digit()) && number.parse::<u32>().is_ok()
    })
}

/// Neither an adapter-supplied evaluateName nor a watch is necessarily a variable path.
pub(super) fn plain_path(path: &str) -> bool {
    path.len() <= 1024 && path.split('.').all(|part| part.split("->").all(|field| {
        let mut parts = field.split('[');
        identifier(parts.next().unwrap_or_default()) && parts.all(index)
    }))
}
