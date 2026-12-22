//! The session's cookies (RFC 6265) for the hosts of [`crate::client`]. A value is kept as it came, quotes included:
//! Apple's trusted-browser cookie (`DES...`) counts only with them, which is why spaceship puts them back by hand.
//! Every request is https, so `Secure` needs no check on the way out.

use serde::{Deserialize, Serialize};
use time::{Date, Month, OffsetDateTime, Time};
use zeroize::Zeroizing;

const MAX_COOKIES: usize = 200;
const MAX_LENGTH: usize = 16 * 1024;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct CookieJar(Vec<Cookie>);

#[derive(Clone, Serialize, Deserialize)]
struct Cookie {
    name: String,
    value: Zeroizing<String>,
    domain: String,
    /// Without a `Domain` attribute the cookie is for its own host only.
    host_only: bool,
    path: String,
    /// Unix seconds; None lives as long as the session.
    expires: Option<i64>,
}

impl CookieJar {
    pub(crate) fn store(&mut self, host: &str, path: &str, header: &str, now: i64) {
        let Some(cookie) = parse(host, path, header, now) else { return };
        self.0.retain(|old| (&old.name, &old.domain, &old.path) != (&cookie.name, &cookie.domain, &cookie.path));
        if cookie.expires.is_none_or(|expires| expires > now) && self.0.len() < MAX_COOKIES {
            self.0.push(cookie);
        }
    }

    /// The `Cookie` header for a request.
    pub(crate) fn header(&self, host: &str, path: &str, now: i64) -> Option<String> {
        let mut cookies: Vec<&Cookie> = self
            .0
            .iter()
            .filter(|cookie| if cookie.host_only { cookie.domain == host } else { domain_matches(host, &cookie.domain) })
            .filter(|cookie| path_matches(path, &cookie.path) && cookie.expires.is_none_or(|expires| expires > now))
            .collect();
        cookies.sort_by_key(|cookie| std::cmp::Reverse(cookie.path.len()));
        let pairs: Vec<String> = cookies.iter().map(|cookie| format!("{}={}", cookie.name, *cookie.value)).collect();
        (!pairs.is_empty()).then(|| pairs.join("; "))
    }

    /// Only what tells Apple that it trusts this browser, for a later sign-in without a code.
    pub(crate) fn trusted_browser(&self) -> CookieJar {
        CookieJar(self.0.iter().filter(|cookie| cookie.name.starts_with("DES")).cloned().collect())
    }
}

fn parse(host: &str, path: &str, header: &str, now: i64) -> Option<Cookie> {
    if header.len() > MAX_LENGTH || header.bytes().any(|byte| byte.is_ascii_control()) {
        return None;
    }
    let mut parts = header.split(';');
    let (name, value) = parts.next()?.split_once('=')?;
    let (name, value) = (name.trim(), value.trim());
    if name.is_empty() {
        return None;
    }
    let mut cookie = Cookie {
        name: name.to_owned(),
        value: Zeroizing::new(value.to_owned()),
        domain: host.to_owned(),
        host_only: true,
        path: default_path(path).to_owned(),
        expires: None,
    };
    let mut max_age = None;
    for attribute in parts {
        let (name, value) = attribute.split_once('=').unwrap_or((attribute, ""));
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "domain" if !value.is_empty() => {
                let domain = value.trim_start_matches('.').to_ascii_lowercase();
                // `Domain=com` would send the cookie to every site.
                if !domain_matches(host, &domain) || !domain_matches(&domain, "apple.com") {
                    return None;
                }
                (cookie.domain, cookie.host_only) = (domain, false);
            }
            "path" if value.starts_with('/') => cookie.path = value.to_owned(),
            "max-age" => max_age = value.parse::<i64>().ok().or(max_age),
            "expires" => cookie.expires = parse_date(value).or(cookie.expires),
            _ => {}
        }
    }
    if let Some(seconds) = max_age {
        cookie.expires = Some(now.saturating_add(seconds));
    }
    Some(cookie)
}

fn domain_matches(host: &str, domain: &str) -> bool {
    host.strip_suffix(domain).is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

fn path_matches(path: &str, cookie: &str) -> bool {
    path.strip_prefix(cookie).is_some_and(|rest| rest.is_empty() || cookie.ends_with('/') || rest.starts_with('/'))
}

fn default_path(path: &str) -> &str {
    match path.rfind('/') {
        None | Some(0) => "/",
        Some(end) => &path[..end],
    }
}

/// `Tue, 22 Dec 2026 02:37:13 GMT`, also with dashes in the date.
fn parse_date(text: &str) -> Option<i64> {
    let mut parts = text.split([' ', ',', '-']).filter(|part| !part.is_empty()).skip(1);
    let day = parts.next()?.parse().ok()?;
    let month = parts.next()?;
    let names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let month = Month::try_from(names.iter().position(|name| month.eq_ignore_ascii_case(name))? as u8 + 1).ok()?;
    let year = match parts.next()?.parse::<i32>().ok()? {
        year @ 0..70 => year + 2000,
        year @ 70..100 => year + 1900,
        year => year,
    };
    let mut clock = parts.next()?.split(':').map(|part| part.parse::<u8>().ok());
    let time = Time::from_hms(clock.next()??, clock.next()??, clock.next()??).ok()?;
    Some(OffsetDateTime::new_utc(Date::from_calendar_date(year, month, day).ok()?, time).unix_timestamp())
}

/// `2026-04-28T15:57:11Z`, or the day alone.
pub(crate) fn parse_iso(text: &str) -> Option<i64> {
    let (date, time) = text.trim_end_matches('Z').split_once('T').unwrap_or((text, "00:00:00"));
    let mut date = date.split('-');
    let year = date.next()?.parse().ok()?;
    let month = Month::try_from(date.next()?.parse::<u8>().ok()?).ok()?;
    let date = Date::from_calendar_date(year, month, date.next()?.parse().ok()?).ok()?;
    let mut time = time.split([':', '.']).map(|part| part.parse::<u8>().ok());
    let time = Time::from_hms(time.next()??, time.next()??, time.next()??).ok()?;
    Some(OffsetDateTime::new_utc(date, time).unix_timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;

    const IDMSA: &str = "idmsa.apple.com";
    const CONNECT: &str = "appstoreconnect.apple.com";

    fn jar(host: &str, path: &str, headers: &[&str]) -> CookieJar {
        let mut jar = CookieJar::default();
        headers.iter().for_each(|header| jar.store(host, path, header, 1000));
        jar
    }

    #[test]
    fn sends_a_cookie_by_domain_and_path() {
        let jar = jar(
            IDMSA,
            "/appleauth/auth/signin",
            &["dslang=US-EN; Domain=apple.com; Path=/; Secure; HttpOnly", "aasp=1; Domain=.idmsa.apple.com; Path=/", "own=2; Path=/", "deep=3"],
        );
        assert_eq!(jar.header(IDMSA, "/appleauth/auth", 1000).as_deref(), Some("deep=3; dslang=US-EN; aasp=1; own=2"));
        assert_eq!(jar.header(IDMSA, "/appleauth/authority", 1000).as_deref(), Some("dslang=US-EN; aasp=1; own=2"));
        assert_eq!(jar.header(CONNECT, "/", 1000).as_deref(), Some("dslang=US-EN"));
    }

    #[test]
    fn refuses_a_foreign_domain_and_a_control_character() {
        for header in ["a=1; Domain=com", "a=1; Domain=example.com", "a=1; Domain=appstoreconnect.apple.com", "a=1; Domain=evilapple.com", "a=1\r\nb=2", "=1", "a"] {
            assert_eq!(jar(IDMSA, "/", &[header]).header(IDMSA, "/", 1000), None, "{header}");
        }
    }

    #[test]
    fn a_cookie_expires_and_can_be_removed() {
        let jar = jar(IDMSA, "/", &["a=1; Max-Age=10", "b=1; Expires=Thu, 01 Jan 1970 00:20:00 GMT", "c=1", "c=; Max-Age=0", "d=1; Expires=Thu, 01-Jan-1970 00:00:01 GMT"]);
        assert_eq!(jar.header(IDMSA, "/", 1009).as_deref(), Some("a=1; b=1"));
        assert_eq!(jar.header(IDMSA, "/", 1010).as_deref(), Some("b=1"));
        assert_eq!(jar.header(IDMSA, "/", 1200), None);
        assert_eq!(parse_date("Tue, 22 Dec 2026 02:37:13 GMT"), Some(1_797_907_033));
    }

    #[test]
    fn a_value_is_wiped() {
        let jar = jar(IDMSA, "/", &["a=1"]);
        let _: &Zeroizing<String> = &jar.0[0].value;
    }

    #[test]
    fn the_trusted_browser_cookie_keeps_its_quotes() {
        let jar = jar(IDMSA, "/", &["DES5c1=\"HSARM==SRVT\"; Domain=idmsa.apple.com; Path=/", "myacinfo=1; Domain=apple.com; Path=/"]).trusted_browser();
        let saved: CookieJar = serde_json::from_str(&serde_json::to_string(&jar).unwrap()).unwrap();
        assert_eq!(saved.header(IDMSA, "/", 1000).as_deref(), Some("DES5c1=\"HSARM==SRVT\""));
    }
}
