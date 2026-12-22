use std::fmt;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::client::{AUTH, Client};
use crate::sign_in::{has_code, refusal};
use crate::{Error, Request, Response, Result, Session};

/// spaceship stops here too, before Apple locks the account.
const MAX_WRONG_CODES: u32 = 3;

const OPTIONS: &str = "verification options";
const SEND: &str = "verification code request";
const VERIFY: &str = "verification code";
const TRUST: &str = "browser trust";

/// A trusted phone number, masked by Apple.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Phone {
    pub id: i64,
    pub number: String,
    /// How Apple reaches this number by default.
    pub delivery: Delivery,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Text,
    Call,
}

impl Delivery {
    fn mode(self) -> &'static str {
        match self {
            Delivery::Text => "sms",
            Delivery::Call => "voice",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeTarget {
    TrustedDevices,
    Phone { id: i64, delivery: Delivery },
}

/// The sign-in that waits for a verification code.
pub struct SecondFactor {
    client: Client,
    apple_id: String,
    service_key: String,
    session_id: String,
    scnt: String,
    code_length: usize,
    phones: Vec<Phone>,
    target: Option<CodeTarget>,
    wrong_codes: u32,
    /// Apple took the code, so a repeated `submit` goes on after it.
    verified: bool,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Options {
    trusted_phone_numbers: Vec<PhoneAnswer>,
    /// Only the old two-step verification has this.
    trusted_devices: Option<Value>,
    no_trusted_devices: Option<bool>,
    fsa_challenge: Option<Value>,
    security_code: Option<CodeState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneAnswer {
    id: i64,
    number_with_dial_code: String,
    push_mode: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CodeState {
    length: Option<usize>,
    valid: Option<bool>,
    too_many_codes_sent: Option<bool>,
    too_many_codes_validated: Option<bool>,
    security_code_locked: Option<bool>,
}

impl SecondFactor {
    pub(crate) fn begin(client: Client, apple_id: &str, service_key: String, answer: &Response) -> Result<Self> {
        let header = |name| answer.header(name).map(str::to_owned).ok_or(Error::ProtocolChanged { step: OPTIONS, status: Some(answer.status) });
        let mut factor = SecondFactor {
            client,
            apple_id: apple_id.to_owned(),
            service_key,
            session_id: header("X-Apple-ID-Session-Id")?,
            scnt: header("scnt")?,
            code_length: 6,
            phones: Vec::new(),
            target: None,
            wrong_codes: 0,
            verified: false,
        };
        let answer = factor.send(OPTIONS, Request::new("GET", AUTH))?;
        let options: Options = answer.json(OPTIONS)?;
        let no_devices = options.no_trusted_devices == Some(true);
        if options.trusted_devices.is_some() {
            return Err(Error::UnsupportedVerification);
        }
        if options.fsa_challenge.is_some() && !(no_devices && !options.trusted_phone_numbers.is_empty()) {
            return Err(Error::SecurityKeyRequired);
        }
        if options.trusted_phone_numbers.is_empty() {
            return Err(match answer.status {
                _ if has_code(&answer, "-28248") => Error::CodeNotSent,
                200..300 => Error::UnsupportedVerification,
                _ => refusal(&answer, OPTIONS),
            });
        }
        if let Some(length) = options.security_code.and_then(|code| code.length).filter(|length| (4..=10).contains(length)) {
            factor.code_length = length;
        }
        factor.phones = options
            .trusted_phone_numbers
            .into_iter()
            .map(|phone| Phone {
                id: phone.id,
                number: phone.number_with_dial_code,
                delivery: if phone.push_mode.as_deref() == Some("voice") { Delivery::Call } else { Delivery::Text },
            })
            .collect();
        factor.target = match &factor.phones[..] {
            _ if !no_devices => Some(CodeTarget::TrustedDevices),
            // Without a trusted device Apple sends the code to the only number at once.
            [phone] => Some(CodeTarget::Phone { id: phone.id, delivery: phone.delivery }),
            _ => None,
        };
        Ok(factor)
    }

    pub fn code_length(&self) -> usize {
        self.code_length
    }

    pub fn phones(&self) -> &[Phone] {
        &self.phones
    }

    /// Where the code went. None when the user has to choose a phone number first, with [`Self::send_code`].
    pub fn target(&self) -> Option<CodeTarget> {
        self.target
    }

    /// Sends a new code. With the current [`Self::target`] this is "Resend Code".
    pub fn send_code(&mut self, target: CodeTarget) -> Result<()> {
        let request = match target {
            CodeTarget::TrustedDevices => Request::new("PUT", format!("{AUTH}/verify/trusteddevice/securitycode")),
            CodeTarget::Phone { id, delivery } => {
                Request::new("PUT", format!("{AUTH}/verify/phone")).json(&json!({ "phoneNumber": { "id": id }, "mode": delivery.mode() }))
            }
        };
        let answer = self.send(SEND, request)?;
        if code_state(&answer).too_many_codes_sent == Some(true) {
            return Err(Error::TooManyCodesSent);
        }
        if has_code(&answer, "-28248") {
            return Err(Error::CodeNotSent);
        }
        if !answer.is_success() {
            return Err(refusal(&answer, SEND));
        }
        self.target = Some(target);
        Ok(())
    }

    /// After [`Error::WrongCode`] the user can type another one.
    pub fn submit(&mut self, code: &str) -> Result<Session> {
        if self.wrong_codes >= MAX_WRONG_CODES {
            return Err(Error::TooManyWrongCodes);
        }
        if !self.verified {
            self.verify(code)?;
            self.verified = true;
        }
        // spaceship goes on after a refusal here: the cookies come all the same, and the session tells if they count.
        self.send(TRUST, Request::new("GET", format!("{AUTH}/2sv/trust")))?;
        let session = Session::open(Client::new(self.client.transport.clone(), self.client.cookies.clone()), &self.apple_id)?;
        Ok(session)
    }

    fn verify(&mut self, code: &str) -> Result<()> {
        let code: String = code.chars().filter(|character| !character.is_whitespace()).collect();
        if code.len() != self.code_length || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(Error::WrongCode);
        }
        let mut body = json!({ "securityCode": { "code": code } });
        let kind = match self.target {
            Some(CodeTarget::Phone { id, delivery }) => {
                body["phoneNumber"] = json!({ "id": id });
                body["mode"] = delivery.mode().into();
                "phone"
            }
            _ => "trusteddevice",
        };
        let answer = self.send(VERIFY, Request::new("POST", format!("{AUTH}/verify/{kind}/securitycode")).json(&body))?;
        let state = code_state(&answer);
        // icloud-photos-sync: Apple also takes a code with a 409.
        if answer.is_success() || (answer.status == 409 && state.valid == Some(true)) {
            return Ok(());
        }
        if state.too_many_codes_validated == Some(true) || state.security_code_locked == Some(true) {
            self.wrong_codes = MAX_WRONG_CODES;
            return Err(Error::TooManyWrongCodes);
        }
        match answer.status {
            412 => Err(Error::TermsToAccept),
            status if matches!(status, 400 | 401) || has_code(&answer, "-21669") => {
                self.wrong_codes += 1;
                Err(if self.wrong_codes < MAX_WRONG_CODES { Error::WrongCode } else { Error::TooManyWrongCodes })
            }
            _ => Err(refusal(&answer, VERIFY)),
        }
    }

    fn send(&mut self, step: &'static str, request: Request) -> Result<Response> {
        let request = request
            .header("Accept", "application/json")
            .header("X-Apple-ID-Session-Id", self.session_id.as_str())
            .header("X-Apple-Widget-Key", self.service_key.as_str())
            .header("scnt", self.scnt.as_str());
        let answer = self.client.send(step, request)?;
        if let Some(scnt) = answer.header("scnt") {
            self.scnt = scnt.to_owned();
        }
        match answer.status {
            429 | 500.. => Err(answer.unexpected(step)),
            _ => Ok(answer),
        }
    }
}

fn code_state(answer: &Response) -> CodeState {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Body {
        security_code: CodeState,
    }
    serde_json::from_slice(&answer.body).map(|body: Body| body.security_code).unwrap_or_default()
}

impl fmt::Debug for SecondFactor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecondFactor").field("code_length", &self.code_length).field("target", &self.target).finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::cookies::CookieJar;
    use crate::test_support::{Script, body, olympus};

    /// spaceship/spec/fixtures/client_appleauth_auth_2fa_response.json, cut down.
    fn options() -> Value {
        json!({
            "trustedPhoneNumbers": [
                { "numberWithDialCode": "+49 •••• •••••85", "pushMode": "sms", "id": 1 },
                { "numberWithDialCode": "+49 ••••• •••••80", "pushMode": "voice", "id": 3 },
            ],
            "securityCode": { "length": 6, "tooManyCodesSent": false, "tooManyCodesValidated": false, "securityCodeLocked": false },
            "authenticationType": "hsa2",
        })
    }

    fn begin(options: Value) -> (Arc<Script>, Result<SecondFactor>) {
        let script = Script::new(vec![("GET", AUTH.to_owned(), body(200, options).with("scnt", "s-2"))]);
        let answer = body(409, json!({})).with("scnt", "s-1").with("X-Apple-ID-Session-Id", "id-1");
        let factor = SecondFactor::begin(Client::new(script.clone(), CookieJar::default()), "dev@example.com", "key".to_owned(), &answer);
        (script, factor)
    }

    fn device_code(answer: Response) -> (&'static str, String, Response) {
        ("POST", format!("{AUTH}/verify/trusteddevice/securitycode"), answer)
    }

    fn trust() -> (&'static str, String, Response) {
        ("GET", format!("{AUTH}/2sv/trust"), body(204, json!({})).with("Set-Cookie", "DES1=\"a==\"; Domain=idmsa.apple.com; Path=/"))
    }

    #[test]
    fn a_code_from_a_trusted_device_signs_in() {
        let (script, factor) = begin(options());
        let mut factor = factor.unwrap();
        assert_eq!((factor.code_length(), factor.target()), (6, Some(CodeTarget::TrustedDevices)));
        assert_eq!(factor.phones()[1].delivery, Delivery::Call);
        assert_eq!(factor.submit("12345").unwrap_err(), Error::WrongCode);
        script.push(device_code(body(204, json!({}))));
        script.push(trust());
        script.push(olympus());
        let session = factor.submit(" 123 456 ").unwrap();
        assert!(session.save().expose().contains("DES1"));
        let requests = script.finish();
        assert_eq!(requests[0].header("scnt"), Some("s-1"));
        assert_eq!(requests[1].header("scnt"), Some("s-2"));
        assert_eq!(requests[1].header("X-Apple-ID-Session-Id"), Some("id-1"));
        assert_eq!(requests[1].json(), json!({ "securityCode": { "code": "123456" } }));
    }

    #[test]
    fn a_text_or_a_call_goes_to_the_chosen_number() {
        let (script, factor) = begin(options());
        let mut factor = factor.unwrap();
        script.push(("PUT", format!("{AUTH}/verify/phone"), body(200, json!({}))));
        factor.send_code(CodeTarget::Phone { id: 3, delivery: Delivery::Call }).unwrap();
        script.push(("POST", format!("{AUTH}/verify/phone/securitycode"), body(409, json!({ "securityCode": { "valid": true } }))));
        script.push(trust());
        script.push(olympus());
        factor.submit("123456").unwrap();
        let requests = script.finish();
        assert_eq!(requests[1].json(), json!({ "phoneNumber": { "id": 3 }, "mode": "voice" }));
        assert_eq!(requests[2].json(), json!({ "securityCode": { "code": "123456" }, "phoneNumber": { "id": 3 }, "mode": "voice" }));
    }

    #[test]
    fn without_devices_the_only_number_has_the_code_and_several_ask_for_a_choice() {
        let mut one = options();
        one["noTrustedDevices"] = true.into();
        let mut several = one.clone();
        several["fsaChallenge"] = json!({ "challenge": "x" });
        one["trustedPhoneNumbers"].as_array_mut().unwrap().pop();
        assert_eq!(begin(one).1.unwrap().target(), Some(CodeTarget::Phone { id: 1, delivery: Delivery::Text }));
        assert_eq!(begin(several).1.unwrap().target(), None);
    }

    #[test]
    fn refuses_the_second_factors_it_does_not_have() {
        let mut key = options();
        key["fsaChallenge"] = json!({ "challenge": "x", "keyHandles": [] });
        for (options, expected) in [
            (key, Error::SecurityKeyRequired),
            (json!({ "fsaChallenge": {} }), Error::SecurityKeyRequired),
            (json!({ "trustedDevices": [{ "id": "1" }] }), Error::UnsupportedVerification),
            (json!({}), Error::UnsupportedVerification),
            (json!({ "noTrustedDevices": true, "serviceErrors": [{ "code": "-28248" }] }), Error::CodeNotSent),
        ] {
            assert_eq!(begin(options).1.unwrap_err(), expected);
        }
    }

    #[test]
    fn three_wrong_codes_end_the_sign_in() {
        let (script, factor) = begin(options());
        let mut factor = factor.unwrap();
        for expected in [Error::WrongCode, Error::WrongCode, Error::TooManyWrongCodes] {
            script.push(device_code(body(401, json!({ "service_errors": [{ "code": "-21669" }], "hasError": true }))));
            assert_eq!(factor.submit("000000").unwrap_err(), expected);
        }
        assert_eq!(factor.submit("000000").unwrap_err(), Error::TooManyWrongCodes);
        script.finish();
    }

    #[test]
    fn too_many_codes() {
        let (script, factor) = begin(options());
        let mut factor = factor.unwrap();
        script.push(("PUT", format!("{AUTH}/verify/trusteddevice/securitycode"), body(423, json!({ "securityCode": { "tooManyCodesSent": true } }))));
        assert_eq!(factor.send_code(CodeTarget::TrustedDevices).unwrap_err(), Error::TooManyCodesSent);
        script.push(device_code(body(403, json!({ "securityCode": { "tooManyCodesValidated": true } }))));
        assert_eq!(factor.submit("000000").unwrap_err(), Error::TooManyWrongCodes);
        script.finish();
    }

    /// The code counts once, so what follows it is repeated without it.
    #[test]
    fn goes_on_after_a_lost_connection_without_the_code() {
        let (script, factor) = begin(options());
        let mut factor = factor.unwrap();
        script.push(device_code(body(204, json!({}))));
        script.push(trust());
        assert_eq!(factor.submit("123456").unwrap_err(), Error::Offline);
        script.push(trust());
        script.push(olympus());
        factor.submit("123456").unwrap();
        script.finish();
    }
}
