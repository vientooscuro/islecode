//! The proof of work Apple asks for before it checks a password (`X-Apple-HC`), after spaceship's hashcash.rb:
//! `1:<bits>:<date>:<challenge>::<counter>`, with a decimal counter and no random part, whose SHA-1 starts with `bits`
//! zero bits.

use std::fmt::Write;

use time::OffsetDateTime;

/// Apple asks for 10 or 11 bits. More than this would keep a core busy for seconds.
const MAX_BITS: u32 = 20;

/// None when the challenge is out of bounds.
pub(crate) fn mint(bits: u32, challenge: &str, now: OffsetDateTime) -> Option<String> {
    let known = !challenge.is_empty() && challenge.len() <= 256 && challenge.bytes().all(|byte| byte.is_ascii_graphic());
    if bits > MAX_BITS || !known {
        return None;
    }
    let (date, time) = (now.date(), now.time());
    let mut stamp = format!(
        "1:{bits}:{:04}{:02}{:02}{:02}{:02}{:02}:{challenge}::",
        date.year(),
        u8::from(date.month()),
        date.day(),
        time.hour(),
        time.minute(),
        time.second()
    );
    let prefix = stamp.len();
    // 32 times the expected work: a miss is about e^-32.
    (0u64..32 << bits).find_map(|counter| {
        stamp.truncate(prefix);
        let _ = write!(stamp, "{counter}");
        let digest = sha1_smol::Sha1::from(&stamp).digest().bytes();
        let head = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
        (head.leading_zeros() >= bits).then(|| stamp.clone())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Made by a Ruby script with the search of spaceship's `Hashcash.make` and a fixed date.
    #[test]
    fn mints_the_stamps_of_spaceship() {
        let now = OffsetDateTime::from_unix_timestamp(1_797_905_594).unwrap();
        let challenge = "4d74fb15eb23f465f1f6fcbf534e5877";
        for (bits, counter) in [(1, 3), (10, 319), (11, 651)] {
            assert_eq!(mint(bits, challenge, now).unwrap(), format!("1:{bits}:20261222021314:{challenge}::{counter}"));
        }
    }

    #[test]
    fn refuses_a_challenge_out_of_bounds() {
        let now = OffsetDateTime::UNIX_EPOCH;
        assert_eq!(mint(21, "abc", now), None);
        assert_eq!(mint(1, "", now), None);
        assert_eq!(mint(1, "a\r\nCookie: b", now), None);
    }
}
