//! The client half of SRP-6a (RFC 5054, 2048 bits, SHA-256) as Apple's sign-in runs it, after fastlane-sirp:
//! k = H(N | PAD(g)), u = H(PAD(A) | PAD(B)), x = H(salt | H(":" | key)) with no account name in it,
//! S = (B - k*g^x)^(a + u*x), K = H(S), M1 = H(H(N) ^ H(PAD(g)) | H(account) | salt | A | B | K), M2 = H(A | M1 | K).
//! A and S go into a hash without leading zero bytes. Only A, M1 and M2 leave the process.

use crypto_bigint::modular::{FixedMontyForm, FixedMontyParams};
use crypto_bigint::{Odd, U256, U512, U1024, U2048};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const SIZE: usize = 256;

const N: Odd<U2048> = Odd::<U2048>::from_be_hex(concat!(
    "AC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050A37329CBB4A099ED8193E0757767A13D",
    "D52312AB4B03310DCD7F48A9DA04FD50E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B8",
    "55F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773BCA97B43A23FB801676BD207A436C6481",
    "F1D2B9078717461A5B9D32E688F87748544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6",
    "AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB694B5C803D89F7AE435DE236D525F5475",
    "9B65E372FCD68EF20FA7111F9E4AFF73",
));
const G: U2048 = U2048::from_u8(2);

/// How Apple derives the SRP password from the account's password.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Protocol {
    S2k,
    /// The older one, which hashes the SHA-256 of the password as lowercase hex.
    S2kFo,
}

impl Protocol {
    pub(crate) fn parse(name: &str) -> Option<Self> {
        match name {
            "s2k" => Some(Protocol::S2k),
            "s2k_fo" => Some(Protocol::S2kFo),
            _ => None,
        }
    }

    pub(crate) fn derive_key(self, password: &str, salt: &[u8], iterations: u32) -> Zeroizing<[u8; 32]> {
        let digest = Zeroizing::new(hash(&[password.as_bytes()]));
        let mut key = Zeroizing::new([0; 32]);
        match self {
            Protocol::S2k => pbkdf2::pbkdf2_hmac::<Sha256>(&digest[..], salt, iterations, &mut key[..]),
            Protocol::S2kFo => {
                let mut hex = Zeroizing::new([0; 64]);
                for (index, byte) in digest.iter().enumerate() {
                    hex[2 * index] = b"0123456789abcdef"[usize::from(byte >> 4)];
                    hex[2 * index + 1] = b"0123456789abcdef"[usize::from(byte & 15)];
                }
                pbkdf2::pbkdf2_hmac::<Sha256>(&hex[..], salt, iterations, &mut key[..]);
            }
        }
        key
    }
}

pub(crate) struct Proof {
    pub m1: [u8; 32],
    /// What a server that knows the account's verifier answers.
    pub m2: [u8; 32],
}

pub(crate) struct Client {
    secret: Zeroizing<U256>,
    public: [u8; SIZE],
}

impl Client {
    pub(crate) fn new(secret: &[u8; 32]) -> Self {
        let secret = Zeroizing::new(U256::from_be_slice(secret));
        let public = FixedMontyForm::new(&G, &params()).pow(&*secret).retrieve();
        Client { secret, public: bytes(&public) }
    }

    /// A, as `signin/init` sends it.
    pub(crate) fn public(&self) -> &[u8] {
        without_zeros(&self.public)
    }

    /// None when the server's B is no valid public key.
    pub(crate) fn proof(&self, account: &str, key: &[u8; 32], salt: &[u8], server: &[u8]) -> Option<Proof> {
        let params = params();
        let padded = server.len().checked_sub(SIZE).map_or(Some(server), |extra| (extra == 0).then_some(server))?;
        let mut server_public = [0; SIZE];
        server_public[SIZE - padded.len()..].copy_from_slice(padded);
        let b = FixedMontyForm::new(&U2048::from_be_slice(&server_public), &params);
        let u = U256::from_be_slice(&hash(&[&self.public, &server_public]));
        if bool::from(b.retrieve().is_zero()) || bool::from(u.is_zero()) {
            return None;
        }

        let inner = Zeroizing::new(hash(&[b":", key]));
        let x = Zeroizing::new(U256::from_be_slice(&*Zeroizing::new(hash(&[salt, &inner[..]]))));
        let (n_hash, g_hash) = (hash(&[&bytes(N.as_ref())]), hash(&[&bytes(&G)]));
        let k = U256::from_be_slice(&hash(&[&bytes(N.as_ref()), &bytes(&G)])).resize();

        let verifier = Zeroizing::new(FixedMontyForm::new(&G, &params).pow(&*x));
        let base = Zeroizing::new(b.sub(&FixedMontyForm::new(&k, &params).mul(&verifier)));
        let product: Zeroizing<U512> = Zeroizing::new(u.concatenating_mul(&*x));
        // The sum needs 513 bits.
        let exponent: Zeroizing<U1024> = Zeroizing::new(product.resize().wrapping_add(&Zeroizing::new(self.secret.resize())));
        let shared = Zeroizing::new(bytes(&Zeroizing::new(base.pow_bounded_exp(&*exponent, 513).retrieve())));
        let session = Zeroizing::new(hash(&[without_zeros(&shared[..])]));

        let group: [u8; 32] = std::array::from_fn(|index| n_hash[index] ^ g_hash[index]);
        let m1 = hash(&[&group, &hash(&[account.as_bytes()]), salt, self.public(), server, &session[..]]);
        let m2 = hash(&[self.public(), &m1, &session[..]]);
        Some(Proof { m1, m2 })
    }
}

fn params() -> FixedMontyParams<{ U2048::LIMBS }> {
    FixedMontyParams::new_vartime(N)
}

fn hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut hash = Sha256::new();
    parts.iter().for_each(|part| hash.update(part));
    hash.finalize().into()
}

fn bytes(number: &U2048) -> [u8; SIZE] {
    let mut out = [0; SIZE];
    out.copy_from_slice(number.to_be_bytes().as_ref());
    out
}

fn without_zeros(bytes: &[u8]) -> &[u8] {
    &bytes[bytes.iter().take_while(|byte| **byte == 0).count()..]
}

/// The vectors come from a Ruby script that ran the client and the server formulas of the fastlane-sirp 1.1.0 gem, with
/// Ruby's OpenSSL for PBKDF2, on an invented account and password. The gem's server agreed on the shared secret.
#[cfg(test)]
pub(crate) mod vectors {
    pub(crate) const ACCOUNT: &str = "dev@example.com";
    pub(crate) const PASSWORD: &str = "Pa55 word-\u{e9}";

    pub(crate) struct Vector {
        pub protocol: &'static str,
        pub iterations: u32,
        pub salt: &'static str,
        pub key: &'static str,
        pub secret: &'static str,
        pub server: &'static str,
        pub m1: &'static str,
        pub m2: &'static str,
    }

    pub(crate) const S2K: Vector = Vector {
        protocol: "s2k",
        iterations: 1200,
        salt: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        key: "d39fb610d54ebc03aa2e2942fe3eb4f1d467eb67bc31045cbdbe891b459eb74a",
        secret: "ec89a9145e15b75149f6e16f82834d203a8efe006ca7cc024b25ebadcabe7ce0",
        server: "785ae393b8d4788b39b26429b669dc80d1fe87fe49a1e917b08e7506384128313af285b4987ab316452d48aa9309573b1608b1ee647a44b2cd57d906fc9e8014c7a65510b5f18a6ed6bf5322f7da58f2f737ce737bf4781cf0e8ea754978f01927f9f31b52e9847eb109bb0e2d8a162a462b1ee01eecc5b033c347f77078d2d2b37a5ae1f48379c215976e47b958f5b1caac08ac519a152b0b9fea8bc6b30e891ac1729b57660ef672178c976d48195012868efc48de25b8af963b841f280de154a09f1c41ec9e0fff5bd033949c88e43a33e7ea7c71c7788c0f8a5f65ca2a1bc0b8573dc4cb56248dea9ffff7c202a8d6523b1b1beddb49f88065cbf4e02260",
        m1: "f899b7a4c4ff8e2e05daad1a6d33038dcc10fcd881002c1f3bffb9228f605848",
        m2: "09675037cbdb964c61ca4ba860b534725ca12463b60eae8bc4c43ef25c3aad11",
    };
    pub(crate) const S2K_FO: Vector = Vector {
        protocol: "s2k_fo",
        iterations: 20136,
        salt: "00112233445566778899aabbccddeeff",
        key: "1220b35b91508001a53d2d8c230ab1f0e00f6e4de3b1ce7e3b114c65038be693",
        secret: "5404442a4fab01dfd71bb0c6c9fbdf5ae5ef8421d3a50412e65238674d7b0399",
        server: "334597c655468b509c361131a5dd9aeffeb7761da734c99a152361b57d993b7134d9610688ae6b1a062ea550f1c2635d9af2ca346c94160c10e808818cbdfde76c370b57d07d625015dfc4f776f2a435faaa2f3937623c756fc5046708949ce7c342b706785d3f5d7accac8aa267d15d24d5d8d8ad0654dda10da87be12d48b9808478769a69eaf31a5508ce36a484a78a34e7ccf4f4a56c602abef663a88f932e50f0bf441fdb83f55417155deeecc23728484eca61d35b2f1fde9d824a5cb5d484c39b53bd945a265d6caff2ac69a274ef14e542faedf94b1abc0cb362fca8147b82c668d9afd8a35f6a551fe2269d9aa3a9a654799f805ddce795dbc04888",
        m1: "3130a0f1a3a3a5734f725d58ad2021d87a997852d1436553b5ffe6f1674b7b11",
        m2: "62f99662808ceafc8c97e38861c081eca59a267e363a3048f802b182dce5b6ff",
    };

    pub(crate) fn unhex(hex: &str) -> Vec<u8> {
        (0..hex.len()).step_by(2).map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::vectors::{ACCOUNT, PASSWORD, S2K, S2K_FO, unhex};
    use super::*;

    fn client(secret: &str) -> Client {
        Client::new(&unhex(secret).try_into().unwrap())
    }

    #[test]
    fn derives_the_password_and_the_proofs_of_fastlane_sirp() {
        for vector in [S2K, S2K_FO] {
            let salt = unhex(vector.salt);
            let key = Protocol::parse(vector.protocol).unwrap().derive_key(PASSWORD, &salt, vector.iterations);
            assert_eq!(key[..], unhex(vector.key));
            let proof = client(vector.secret).proof(ACCOUNT, &key, &salt, &unhex(vector.server)).unwrap();
            assert_eq!(proof.m1[..], unhex(vector.m1));
            assert_eq!(proof.m2[..], unhex(vector.m2));
        }
        assert_eq!(Protocol::parse("s2k_new"), None);
    }

    /// The shared secret of this one has a leading zero byte, and B is a single byte.
    #[test]
    fn hashes_a_short_shared_secret_without_its_zeros() {
        let client = client("8cd2c396c6fc760536f65786eb26761a09cf351c92458bb61a1e23f57b665b47");
        let proof = client.proof(ACCOUNT, &[0x11; 32], &[0xaa; 16], &[5]).unwrap();
        assert_eq!(proof.m1[..], unhex("a35b55fe70361fc8fc2710bee4fabf7cee3ec135791e0dec206754b29d1b3f66"));
        assert_eq!(proof.m2[..], unhex("b93137ac3bb6d9449d517c6546dc5930e9ab995b3a23787fd2a26c99680b4d1c"));
    }

    #[test]
    fn refuses_a_server_key_that_is_zero_modulo_n() {
        let client = client(S2K.secret);
        for server in [vec![], vec![0], vec![0; SIZE], bytes(N.as_ref()).to_vec(), vec![1; SIZE + 1]] {
            assert!(client.proof(ACCOUNT, &[1; 32], &[1; 16], &server).is_none());
        }
    }
}
