use std::fmt;

use serde_json::Value;

use super::asks_to_sign_in;
use crate::{Error, Response, Result};

/// Why the portal said no, with its own code and words.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub reason: RefusalReason,
    pub step: &'static str,
    /// The portal's `resultCode`.
    pub code: Option<i64>,
    /// The portal's message as plain text, empty when it sent none.
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalReason {
    MissingRight(Right),
    AgreementToAccept,
    CertificateLimit,
    DeviceLimit,
    /// Another team, or this one, has the bundle id.
    BundleIdTaken,
    MembershipExpired,
    Other,
}

/// What a member may or may not do in a team.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Right {
    /// Seeing Certificates, Identifiers & Profiles at all.
    View,
    DevelopmentCertificate,
    DistributionCertificate,
    DeveloperIdCertificate,
    Device,
    AppId,
    DevelopmentProfile,
    DistributionProfile,
}

impl Right {
    /// Who has the right, after "Permissions in account" of https://developer.apple.com/help/account/access/roles/.
    fn sentence(self) -> &'static str {
        match self {
            Right::View => {
                "Your role has no access to Certificates, Identifiers & Profiles. The Account Holder or an Admin can grant it in Users and Access of App Store Connect."
            }
            Right::DevelopmentCertificate => {
                "You may not create a development certificate in this team. The Account Holder or an Admin can give you access to Certificates, Identifiers & Profiles in Users and Access of App Store Connect."
            }
            Right::DistributionCertificate => "You may not create a distribution certificate in this team. Ask the Account Holder or an Admin.",
            Right::DeveloperIdCertificate => "Only the Account Holder of the team can create a Developer ID certificate.",
            Right::Device => {
                "You may not register a device in this team. Ask the Account Holder, an Admin or an App Manager: the Developer role can do it only through Xcode's automatic signing."
            }
            Right::AppId => {
                "You may not register or change an app ID in this team. Ask the Account Holder, an Admin or an App Manager: the Developer role can do it only through Xcode's automatic signing."
            }
            Right::DevelopmentProfile => {
                "You may not create a development profile in this team. Ask the Account Holder, an Admin or an App Manager: the Developer role can do it only through Xcode's automatic signing."
            }
            Right::DistributionProfile => {
                "You may not create a distribution profile in this team. Ask the Account Holder, an Admin or an App Manager with access to Certificates, Identifiers & Profiles."
            }
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let reason = match self.reason {
            RefusalReason::MissingRight(right) => right.sentence(),
            RefusalReason::AgreementToAccept => "The Account Holder has to accept Apple's updated agreement at developer.apple.com/account.",
            RefusalReason::CertificateLimit => "The team, or you, already have as many certificates of this kind as Apple allows. Use one of them, or ask its owner or an Admin to revoke one.",
            RefusalReason::DeviceLimit => "The team registered as many devices of this kind as Apple allows for this membership year.",
            RefusalReason::BundleIdTaken => "The bundle ID is not available: it belongs to an app ID that this team cannot use. Choose another one.",
            RefusalReason::MembershipExpired => "The team's membership of the Apple Developer Program expired. The Account Holder can renew it.",
            RefusalReason::Other => return write!(f, "Apple refused the {}{}", self.step, self.answer()),
        };
        write!(f, "{reason}{}", if self.message.is_empty() && self.code.is_none() { String::new() } else { format!(" Apple's answer{}", self.answer()) })
    }
}

impl Refusal {
    fn answer(&self) -> String {
        let code = self.code.map(|code| format!(" ({code})")).unwrap_or_default();
        if self.message.is_empty() { format!("{code}.") } else { format!(": {}{code}", self.message) }
    }
}

/// The JSON of an answer that did what was asked.
pub(super) fn accepted(answer: &Response, step: &'static str, right: Right) -> Result<Value> {
    if answer.status == 401 || asks_to_sign_in(answer) {
        return Err(Error::SessionExpired);
    }
    let json: Option<Value> = serde_json::from_slice(&answer.body).ok();
    let text = |name: &str| json.as_ref().and_then(|json| json[name].as_str()).unwrap_or_default();
    // The portal answers most refusals with HTTP 200.
    let code = json.as_ref().and_then(|json| json["resultCode"].as_i64().or_else(|| json["resultCode"].as_str()?.parse().ok()));
    // Without a session it says so with HTTP 200 and this code (seen on 2026-12-22).
    if code == Some(1100) {
        return Err(Error::SessionExpired);
    }
    let words = if text("userString").is_empty() { text("resultString") } else { text("userString") };
    match (json.is_some(), code, answer.status) {
        (true, Some(0), 200..300) => Ok(json.expect("a parsed answer")),
        // `resultString` names the right, as in `webservice.certificate.downloadNotAllowed`.
        (true, Some(_), 200..300 | 400..500) if text("resultString").contains("NotAllowed") => Err(refuse(RefusalReason::MissingRight(right), step, code, words)),
        (true, Some(_), 200..300 | 400..500) if answer.status != 403 && answer.status != 429 => Err(classify(step, right, code, words)),
        (_, _, 403) => Err(match classify(step, right, code, words) {
            Error::Portal(Refusal { reason: RefusalReason::Other, .. }) => refuse(RefusalReason::MissingRight(right), step, code, words),
            error => error,
        }),
        // A profile's name that exists gets a plain sentence for an answer.
        (false, _, 200..300) if !answer.body.is_empty() && !answer.body.contains(&b'<') && answer.body.len() < 1000 => {
            Err(classify(step, right, None, &String::from_utf8_lossy(&answer.body)))
        }
        _ => Err(answer.unexpected(step)),
    }
}

/// Only two codes are known, 7460 and 9401 (AltSign has them for the same service), so the words decide the rest.
pub(super) fn classify(step: &'static str, right: Right, code: Option<i64>, message: &str) -> Error {
    let words = message.to_lowercase();
    let has = |part: &str| words.contains(part);
    let reason = if code == Some(7460) || has("already have a current") || (has("maximum") && has("certificate")) {
        RefusalReason::CertificateLimit
    } else if has("maximum") && has("device") {
        RefusalReason::DeviceLimit
    } else if code == Some(9401) || has("cannot be registered to your development team") || (has("identifier") && has("not available")) {
        RefusalReason::BundleIdTaken
    } else if has("agreement") {
        RefusalReason::AgreementToAccept
    } else if has("membership") && (has("expired") || has("not active")) {
        RefusalReason::MembershipExpired
    } else if ["not permitted", "not allowed", "permission", "privileges", "not authorized"].into_iter().any(has) {
        RefusalReason::MissingRight(right)
    } else {
        RefusalReason::Other
    };
    refuse(reason, step, code, message)
}

fn refuse(reason: RefusalReason, step: &'static str, code: Option<i64>, message: &str) -> Error {
    Error::Portal(Refusal { reason, step, code, message: plain(message) })
}

/// One line without tags, at most 300 characters.
pub(crate) fn plain(message: &str) -> String {
    let mut text = String::with_capacity(message.len());
    let mut in_tag = false;
    for character in message.replace("\\n", " ").chars() {
        match character {
            '<' => in_tag = true,
            '>' if in_tag => {
                in_tag = false;
                text.push(' ');
            }
            _ if in_tag => {}
            character => text.push(if character.is_control() { ' ' } else { character }),
        }
    }
    for (entity, character) in [("&quot;", "\""), ("&#x27;", "'"), ("&#39;", "'"), ("&lt;", "<"), ("&gt;", ">"), ("&nbsp;", " "), ("&amp;", "&")] {
        text = text.replace(entity, character);
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect()
}
