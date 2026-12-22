use std::fmt;

use crate::portal::Refusal;

pub type Result<T> = std::result::Result<T, Error>;

/// Why a step failed. `Display` is a sentence for the user. No variant carries a request or an answer's body, only the
/// message that the portal wrote for the user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    WrongPassword,
    AccountLocked,
    /// Apple holds the sign-in until the user accepts terms or a privacy notice in a browser.
    TermsToAccept,
    /// Apple refused the start of the sign-in twice, before the password check.
    RepeatSignIn,
    WrongCode,
    /// Too many wrong codes. This sign-in is over.
    TooManyWrongCodes,
    /// Apple sends no further code for now. The last one still works.
    TooManyCodesSent,
    /// Apple cannot send a code to this phone number now.
    CodeNotSent,
    SecurityKeyRequired,
    /// Two-step verification, or a second factor this crate does not know.
    UnsupportedVerification,
    NoAppStoreConnectAccess,
    SessionExpired,
    /// The session is on another team than the one asked for, or the account left it.
    UnknownTeam,
    /// The member may not list or create team API keys.
    CannotManageKeys,
    /// The key may exist at Apple, but its private key did not arrive, and Apple serves it only once.
    KeyLost { key_id: Option<String> },
    /// The developer portal said no.
    Portal(Refusal),
    /// Apple takes no upload from a web session.
    UploadNotAvailable,
    /// The member's role may not upload a build of this app.
    CannotUpload,
    /// Apple's reason against this build.
    UploadRefused { message: String },
    /// The build was reserved and sent by another account than the one signed in now.
    OtherAccount,
    /// Apple may have taken the build, or its reservation, without saying so.
    UploadUnconfirmed { upload_id: Option<String> },
    /// The build is no readable `.ipa` or `.pkg`, or changed during the upload.
    UnreadableBuild,
    Cancelled,
    RateLimited,
    ServiceUnavailable { step: &'static str, status: u16 },
    ProtocolChanged { step: &'static str, status: Option<u16> },
    /// The request did not reach Apple.
    Offline,
    /// The connection broke after the request left, so Apple may have carried it out.
    Interrupted,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            Error::WrongPassword => "The Apple ID or password is incorrect. Several wrong attempts can lock the account.",
            Error::AccountLocked => "This Apple Account is locked. Unlock it at iforgot.apple.com, then sign in again.",
            Error::TermsToAccept => "Apple wants you to accept new terms. Sign in at appstoreconnect.apple.com and account.apple.com in a browser, accept them, then try again.",
            Error::RepeatSignIn => "Apple asked to start the sign-in once more. Sign in again.",
            Error::WrongCode => "The verification code is incorrect.",
            Error::TooManyWrongCodes => "Too many incorrect verification codes. Sign in again later.",
            Error::TooManyCodesSent => "Apple sent too many verification codes. Enter the last one you received, or try again later.",
            Error::CodeNotSent => "Apple cannot send a verification code to this phone number now. Try another number, or try again later.",
            Error::SecurityKeyRequired => "This Apple Account signs in with a security key, which this app does not support. Add an API key instead.",
            Error::UnsupportedVerification => "This Apple Account verifies sign-ins in a way this app does not support. Turn on two-factor authentication, or add an API key instead.",
            Error::NoAppStoreConnectAccess => "This Apple Account has no access to App Store Connect. It needs a team of the Apple Developer Program.",
            Error::SessionExpired => "The session expired. Sign in again.",
            Error::UnknownTeam => "The session is not on this team now. Select the team again.",
            Error::CannotManageKeys => "Only the Account Holder or an Admin of the team can manage its API keys, after the Account Holder requested API access in App Store Connect.",
            Error::KeyLost { key_id: Some(id) } => {
                return write!(f, "Apple created the API key {id}, but its private key did not arrive and cannot be downloaded again. Revoke the key in App Store Connect, then create another.");
            }
            Error::KeyLost { key_id: None } => "The answer about the new API key did not arrive. Look for the key in App Store Connect and revoke it there, then create another.",
            Error::Portal(refusal) => return refusal.fmt(f),
            Error::UploadNotAvailable => "App Store Connect takes no upload from a signed-in account this way. Use an app-specific password or an API key.",
            Error::CannotUpload => "Your role may not upload builds of this app. The Account Holder or an Admin can change it in Users and Access of App Store Connect.",
            Error::UploadRefused { message } => return write!(f, "App Store Connect refused the build: {message}"),
            Error::OtherAccount => "Another Apple Account sent this build. Sign in with that account to finish the upload.",
            Error::UploadUnconfirmed { .. } => "App Store Connect did not confirm the upload. Look for the build there before you upload it again.",
            Error::UnreadableBuild => "The build cannot be read. It has to be an .ipa or a .pkg that does not change during the upload.",
            Error::Cancelled => "The upload was cancelled.",
            Error::RateLimited => "Apple limits the requests of this account now. Try again later.",
            Error::ServiceUnavailable { step, status } => {
                return write!(f, "Apple's service is not available now ({step}, HTTP {status}). Try again later.");
            }
            Error::ProtocolChanged { step, status: Some(status) } => {
                return write!(f, "Apple answered in a way this app does not know ({step}, HTTP {status}). Apple may have changed its service.");
            }
            Error::ProtocolChanged { step, status: None } => {
                return write!(f, "Apple answered in a way this app does not know ({step}). Apple may have changed its service.");
            }
            Error::Offline => "Apple cannot be reached. Check the network connection and the proxy.",
            Error::Interrupted => "The connection to Apple broke off before the answer came. The last step may have been done.",
        };
        f.write_str(text)
    }
}

impl std::error::Error for Error {}
