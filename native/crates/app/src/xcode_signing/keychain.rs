//! The signing keys of this Mac: the identities of the Keychain, and a new private key with the request for its
//! certificate. The key is made in the Keychain, never leaves it, and `codesign` may use it.

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFType, CFTypeRef, OSStatus, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use security_framework::base::Error;
use security_framework::certificate::SecCertificate;
use security_framework::item::{ItemClass, ItemSearchOptions, Limit, Reference, SearchResult};
use security_framework::key::{Algorithm, SecKey};
use security_framework::os::macos::keychain::SecKeychain;

/// A certificate whose private key is in the Keychain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    /// SHA-1 of the certificate, as `security find-identity` prints it.
    pub fingerprint: String,
    /// Uppercase hexadecimal without leading zeros.
    pub serial: String,
}

/// The Keychain, which the tests replace.
pub trait Keys: Send + Sync {
    fn identities(&self) -> Result<Vec<Identity>, String>;
    /// Makes a private key and the request for its certificate.
    fn request(&self, label: &str) -> Result<Box<dyn PendingKey>, String>;
}

/// A private key without a certificate yet.
pub trait PendingKey: Send {
    /// The certificate signing request, in PEM.
    fn csr(&self) -> &str;
    /// Puts the certificate, in DER, beside its key.
    fn install(self: Box<Self>, certificate: &[u8]) -> Result<Identity, String>;
    /// Deletes the key: Apple made no certificate for it.
    fn discard(self: Box<Self>);
}

/// The user's default Keychain, or the one a test made.
#[derive(Default)]
pub struct SystemKeys {
    keychain: Option<SecKeychain>,
}

const ITEM_NOT_FOUND: i32 = -25300;

pub(super) fn serial(text: &str) -> String {
    text.trim_start_matches('0').to_uppercase()
}

fn identity(certificate: &SecCertificate) -> Option<Identity> {
    let number: String = certificate.serial_number_bytes().ok()?.iter().map(|byte| format!("{byte:02X}")).collect();
    Some(Identity { fingerprint: apple_id::portal::certificate_fingerprint(&certificate.to_der()), serial: serial(&number) })
}

impl Keys for SystemKeys {
    fn identities(&self) -> Result<Vec<Identity>, String> {
        let mut options = ItemSearchOptions::new();
        options.class(ItemClass::identity()).load_refs(true).limit(Limit::All);
        if let Some(keychain) = &self.keychain {
            options.keychains(std::slice::from_ref(keychain));
        }
        let found = match options.search() {
            Ok(found) => found,
            Err(error) if error.code() == ITEM_NOT_FOUND => return Ok(Vec::new()),
            Err(error) => return Err(error.to_string()),
        };
        let certificates = found.iter().filter_map(|item| if let SearchResult::Ref(Reference::Identity(identity)) = item { identity.certificate().ok() } else { None });
        Ok(certificates.filter_map(|certificate| identity(&certificate)).collect())
    }

    fn request(&self, label: &str) -> Result<Box<dyn PendingKey>, String> {
        let keychain = match &self.keychain {
            Some(keychain) => keychain.clone(),
            None => SecKeychain::default().map_err(|error| error.to_string())?,
        };
        let (public, private) = generate(&keychain, label).map_err(|error| error.to_string())?;
        let mut key = NewKey { keychain, public, private, csr: String::new() };
        let signed = key.public_bytes().ok_or_else(|| "The new key has no public half.".to_owned()).and_then(|public| {
            let body = request_info(label, &public);
            let signature = key.private.create_signature(Algorithm::RSASignatureMessagePKCS1v15SHA256, &body).map_err(|error| error.to_string())?;
            Ok(pem(&der(0x30, &[&body, SHA256_WITH_RSA, &der(0x03, &[&[0], &signature])])))
        });
        match signed {
            Ok(csr) => {
                key.csr = csr;
                Ok(Box::new(key))
            }
            Err(error) => {
                Box::new(key).discard();
                Err(error)
            }
        }
    }
}

struct NewKey {
    keychain: SecKeychain,
    public: SecKey,
    private: SecKey,
    csr: String,
}

impl NewKey {
    /// PKCS#1.
    fn public_bytes(&self) -> Option<Vec<u8>> {
        self.public.external_representation().map(|bytes| bytes.to_vec())
    }
}

impl PendingKey for NewKey {
    fn csr(&self) -> &str {
        &self.csr
    }

    fn install(self: Box<Self>, certificate: &[u8]) -> Result<Identity, String> {
        let certificate = SecCertificate::from_der(certificate).map_err(|error| error.to_string())?;
        let public = certificate.public_key().ok().and_then(|key| key.external_representation()).map(|bytes| bytes.to_vec());
        if public.is_none() || public != self.public_bytes() {
            return Err("Apple's certificate is for another key.".into());
        }
        certificate.add_to_keychain(Some(self.keychain.clone())).map_err(|error| error.to_string())?;
        identity(&certificate).ok_or_else(|| "The new certificate has no serial number.".into())
    }

    fn discard(self: Box<Self>) {
        let _ = (self.private.delete(), self.public.delete());
    }
}

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    static kSecAttrAccess: CFStringRef;
    static kSecAttrIsExtractable: CFStringRef;
    static kSecAttrIsPermanent: CFStringRef;
    static kSecAttrIsSensitive: CFStringRef;
    static kSecAttrKeySizeInBits: CFStringRef;
    static kSecAttrKeyType: CFStringRef;
    static kSecAttrKeyTypeRSA: CFStringRef;
    static kSecAttrLabel: CFStringRef;
    static kSecUseKeychain: CFStringRef;

    fn SecTrustedApplicationCreateFromPath(path: *const std::ffi::c_char, application: *mut CFTypeRef) -> OSStatus;
    fn SecAccessCreate(descriptor: CFStringRef, trusted: CFArrayRef, access: *mut CFTypeRef) -> OSStatus;
    fn SecKeyGeneratePair(parameters: CFDictionaryRef, public: *mut <SecKey as TCFType>::Ref, private: *mut <SecKey as TCFType>::Ref) -> OSStatus;
}

/// An RSA key of 2048 bits in `keychain`, which nobody can export and which this app and codesign may use. The newer
/// SecKeyCreateRandomKey ignores both wishes for a key of the login Keychain.
fn generate(keychain: &SecKeychain, label: &str) -> Result<(SecKey, SecKey), Error> {
    let check = |status: OSStatus| if status == 0 { Ok(()) } else { Err(Error::from_code(status)) };
    let label = CFString::new(label);
    // SAFETY: every argument is a CF object or a NUL-terminated literal that lives through its call. Each call that
    // returns 0 has set its out pointers to objects this function owns, and the wrappers release them once.
    unsafe {
        let trusted = |path: *const std::ffi::c_char| {
            let mut application = std::ptr::null();
            check(SecTrustedApplicationCreateFromPath(path, &mut application))?;
            Ok::<_, Error>(CFType::wrap_under_create_rule(application))
        };
        // Null is the app itself.
        let trusted = CFArray::from_CFTypes(&[trusted(std::ptr::null())?, trusted(c"/usr/bin/codesign".as_ptr())?]);
        let mut access = std::ptr::null();
        check(SecAccessCreate(label.as_concrete_TypeRef(), trusted.as_concrete_TypeRef(), &mut access))?;
        let access = CFType::wrap_under_create_rule(access);
        let name = |name: CFStringRef| CFString::wrap_under_get_rule(name);
        let parameters = CFDictionary::from_CFType_pairs(&[
            (name(kSecAttrKeyType), name(kSecAttrKeyTypeRSA).as_CFType()),
            (name(kSecAttrKeySizeInBits), CFNumber::from(2048).as_CFType()),
            (name(kSecUseKeychain), keychain.as_CFType()),
            (name(kSecAttrLabel), label.as_CFType()),
            (name(kSecAttrIsPermanent), CFBoolean::true_value().as_CFType()),
            (name(kSecAttrIsExtractable), CFBoolean::false_value().as_CFType()),
            (name(kSecAttrIsSensitive), CFBoolean::true_value().as_CFType()),
            (name(kSecAttrAccess), access),
        ]);
        let (mut public, mut private) = (std::ptr::null_mut(), std::ptr::null_mut());
        check(SecKeyGeneratePair(parameters.as_concrete_TypeRef(), &mut public, &mut private))?;
        Ok((SecKey::wrap_under_create_rule(public), SecKey::wrap_under_create_rule(private)))
    }
}

/// `sha256WithRSAEncryption` and `rsaEncryption`, each with its NULL.
const SHA256_WITH_RSA: &[u8] = &[0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x05, 0x00];
const RSA: &[u8] = &[0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
const COMMON_NAME: &[u8] = &[0x06, 0x03, 0x55, 0x04, 0x03];

/// One DER element around `parts`.
fn der(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let length: usize = parts.iter().map(|part| part.len()).sum();
    let mut out = vec![tag];
    if length < 0x80 {
        out.push(length as u8);
    } else {
        let bytes = length.to_be_bytes();
        let bytes = &bytes[bytes.iter().position(|byte| *byte != 0).expect("not zero")..];
        out.push(0x80 | bytes.len() as u8);
        out.extend(bytes);
    }
    parts.iter().for_each(|part| out.extend(*part));
    out
}

/// `CertificationRequestInfo` of RFC 2986 with a common name and no attributes. Apple writes its own subject.
fn request_info(name: &str, public: &[u8]) -> Vec<u8> {
    let name = der(0x30, &[&der(0x31, &[&der(0x30, &[COMMON_NAME, &der(0x0c, &[name.as_bytes()])])])]);
    let key = der(0x30, &[RSA, &der(0x03, &[&[0], public])]);
    der(0x30, &[&[0x02, 0x01, 0x00], &name, &key, &[0xa0, 0x00]])
}

fn pem(request: &[u8]) -> String {
    let text = BASE64_STANDARD.encode(request);
    let lines: Vec<&str> = text.as_bytes().chunks(64).map(|line| std::str::from_utf8(line).expect("base64 is ASCII")).collect();
    format!("-----BEGIN CERTIFICATE REQUEST-----\n{}\n-----END CERTIFICATE REQUEST-----\n", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::process::Command;

    use security_framework::os::macos::keychain::CreateOptions;

    use super::*;

    /// A keychain file of its own. The user's Keychain, search list and default stay out of it.
    struct Temporary {
        folder: PathBuf,
        keys: SystemKeys,
    }

    impl Temporary {
        fn new() -> Self {
            let folder = std::env::temp_dir().join(format!("rscode-signing-keychain-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&folder);
            std::fs::create_dir(&folder).unwrap();
            let keychain = CreateOptions::new().password("temporary").create(folder.join("test.keychain-db")).unwrap();
            Temporary { folder, keys: SystemKeys { keychain: Some(keychain) } }
        }

        fn openssl(&self, args: &[&str]) -> String {
            let output = Command::new("/usr/bin/openssl").args(args).current_dir(&self.folder).output().unwrap();
            assert!(output.status.success(), "openssl {args:?}: {}", String::from_utf8_lossy(&output.stderr));
            format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
        }

        /// A certificate for `csr` by an authority of this test.
        fn certify(&self, csr: &str) -> Vec<u8> {
            std::fs::write(self.folder.join("request.pem"), csr).unwrap();
            self.openssl(&["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=Test CA", "-days", "2"]);
            self.openssl(&["x509", "-req", "-in", "request.pem", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "0x0ABC12", "-days", "2", "-outform", "DER", "-out", "leaf.cer"]);
            std::fs::read(self.folder.join("leaf.cer")).unwrap()
        }
    }

    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    fn user_keychains() -> Vec<u8> {
        ["list-keychains", "default-keychain"].into_iter().flat_map(|command| Command::new("/usr/bin/security").arg(command).output().unwrap().stdout).collect()
    }

    #[test]
    fn a_new_key_signs_its_request_stays_inside_and_takes_its_certificate() {
        let before = user_keychains();
        let _quiet = SecKeychain::disable_user_interaction().unwrap();
        let temporary = Temporary::new();
        assert_eq!(temporary.keys.identities(), Ok(Vec::new()));
        let pending = temporary.keys.request("RSCode Development é").unwrap();
        let certificate = temporary.certify(pending.csr());
        let checked = temporary.openssl(&["req", "-in", "request.pem", "-noout", "-verify", "-text"]);
        assert!(checked.to_lowercase().contains("verify ok") && checked.contains("2048 bit") && checked.contains("sha256WithRSAEncryption"), "{checked}");

        let identity = pending.install(&certificate).unwrap();
        assert_eq!(identity, Identity { fingerprint: apple_id::portal::certificate_fingerprint(&certificate), serial: "ABC12".into() });
        assert_eq!(temporary.keys.identities(), Ok(vec![identity]));

        let (_, private) = generate(temporary.keys.keychain.as_ref().unwrap(), "another").unwrap();
        assert!(private.external_representation().is_none(), "the private key can be exported");
        let dump = Command::new("/usr/bin/security").args(["dump-keychain", "-a"]).arg(temporary.folder.join("test.keychain-db")).output().unwrap();
        let dump = String::from_utf8_lossy(&dump.stdout).into_owned();
        assert_eq!(dump.matches(r#"requirement: identifier "com.apple.security.codesign" and anchor apple"#).count(), 2, "codesign may use both keys");
        assert_eq!(user_keychains(), before);
    }

    #[test]
    fn der_lengths() {
        assert_eq!(der(0x04, &[&[1, 2]]), [4, 2, 1, 2]);
        assert_eq!(der(0x04, &[&[0; 200]])[..3], [4, 0x81, 200]);
        assert_eq!(der(0x04, &[&[0; 300]])[..4], [4, 0x82, 1, 44]);
    }
}
