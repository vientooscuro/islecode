//! Signs the user in to their own Apple Account over `idmsa.apple.com` and keeps the App Store Connect web session, as
//! fastlane and Xcodes do. The protocol is private: Apple can change it, and an unknown answer is an error, not a guess.
//!
//! Every call blocks, so the app calls it on a background thread. HTTP goes through [`Transport`].
//!
//! Followed: fastlane's spaceship (MIT) for the sign-in, the proof of work and the web session, fastlane-sirp
//! (BSD-3-Clause) for the SRP details, XcodesLoginKit as the second implementation, fmsouza/xless and RevenueCat/cli
//! (both MIT) for team API keys. [`portal`] follows spaceship too, and [`upload`]
//! Apple's documentation, with sunbeam27/app-store (MIT) as a second client of the same requests.
#![forbid(unsafe_code)]

mod api_keys;
mod client;
mod cookies;
mod curl;
mod error;
mod hashcash;
pub mod portal;
mod second_factor;
mod secret;
mod session;
mod sign_in;
mod srp;
#[cfg(test)]
mod test_support;
mod transport;
pub mod upload;

pub use api_keys::{ApiKey, KeyRole, NewApiKey};
pub use curl::{CurlTransport, Proxy};
pub use error::{Error, Result};
pub use second_factor::{CodeTarget, Delivery, Phone, SecondFactor};
pub use secret::Secret;
pub use session::{Account, Session, Team};
pub use sign_in::{Progress, SignIn};
pub use transport::{Request, Response, Transport, TransportError};
