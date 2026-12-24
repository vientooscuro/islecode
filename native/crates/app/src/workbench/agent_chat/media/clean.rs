//! Takes the metadata out of an encoded picture and leaves its pixels as they are: where and with what a photo was taken
//! is nobody's business but the user's. None where the file does not add up, as nobody can say then what is in it.
use image::{ImageFormat, metadata::Orientation};

pub(super) fn without_metadata(format: ImageFormat, bytes: &[u8]) -> Option<Vec<u8>> {
    match format {
        ImageFormat::Jpeg => jpeg(bytes),
        ImageFormat::Png => png(bytes),
        ImageFormat::WebP => webp(bytes),
        ImageFormat::Gif => gif(bytes),
        _ => None,
    }
}

const EXIF: &[u8] = b"Exif\0\0";

/// The segment that only says how the picture stands.
fn orientation(value: u8) -> [u8; 36] {
    let mut segment = [0; 36];
    segment[..4].copy_from_slice(&[0xFF, 0xE1, 0, 34]);
    segment[4..10].copy_from_slice(EXIF);
    segment[10..18].copy_from_slice(b"MM\0*\0\0\0\x08");
    // One entry: tag 0x0112, a short, one of it, its value.
    segment[18..32].copy_from_slice(&[0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0]);
    segment
}

/// Keeps what the pixels and their colors need: JFIF, Adobe's transform and the color profile. Exif, XMP, notes of
/// programs and comments go, and what stands after the picture: phones put a video or a second picture there.
fn jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut clean = Vec::with_capacity(bytes.len());
    let mut at = 2;
    clean.extend_from_slice(bytes.get(..at)?);
    loop {
        let &[0xFF, marker] = bytes.get(at..at + 2)? else { return None };
        match marker {
            // A filling byte before a marker.
            0xFF => {
                at += 1;
                continue;
            }
            0xD9 => {
                clean.extend_from_slice(&[0xFF, 0xD9]);
                return Some(clean);
            }
            _ => {}
        }
        let length = bytes.get(at + 2..at + 4)?;
        let length = usize::from(u16::from_be_bytes([length[0], length[1]]));
        let segment = bytes.get(at..at + 2 + length).filter(|_| length >= 2)?;
        let body = &segment[4..];
        match marker {
            0xE1 => {
                let value = body.strip_prefix(EXIF).and_then(Orientation::from_exif_chunk);
                if let Some(value) = value.filter(|value| *value != Orientation::NoTransforms) {
                    clean.extend_from_slice(&orientation(value.to_exif()));
                }
            }
            0xE2 if body.starts_with(b"ICC_PROFILE\0") => clean.extend_from_slice(segment),
            0xE0 | 0xEE => clean.extend_from_slice(segment),
            0xE2..=0xEF | 0xFE => {}
            _ => clean.extend_from_slice(segment),
        }
        at += segment.len();
        if marker == 0xDA {
            // The pixels run to the next marker. In them 0xFF comes with a zero or a restart number.
            let marker = |pair: &[u8]| pair[0] == 0xFF && !matches!(pair[1], 0 | 0xD0..=0xD7 | 0xFF);
            let end = at + bytes[at..].windows(2).position(marker)?;
            clean.extend_from_slice(&bytes[at..end]);
            at = end;
        }
    }
}

fn png(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut clean = Vec::with_capacity(bytes.len());
    let mut at = 8;
    clean.extend_from_slice(bytes.get(..at)?);
    loop {
        let head = bytes.get(at..at + 8)?;
        let length = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
        let chunk = bytes.get(at..at.checked_add(length)?.checked_add(12)?)?;
        if !matches!(&head[4..], b"tEXt" | b"zTXt" | b"iTXt" | b"eXIf" | b"tIME") {
            clean.extend_from_slice(chunk);
        }
        at += chunk.len();
        if &head[4..] == b"IEND" {
            return Some(clean);
        }
    }
}

fn webp(bytes: &[u8]) -> Option<Vec<u8>> {
    let size = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    // What stands after the container is no part of the picture.
    let bytes = bytes.get(..size.checked_add(8)?)?;
    let mut clean = Vec::with_capacity(bytes.len());
    clean.extend_from_slice(bytes.get(..12)?);
    let mut at = 12;
    while at < bytes.len() {
        let head = bytes.get(at..at + 8)?;
        let length = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
        let end = at.checked_add(8)?.checked_add(length)?;
        let part = bytes.get(at..end)?;
        // The picture, its transparency, its colors and its frames.
        if matches!(&head[..4], b"VP8 " | b"VP8L" | b"VP8X" | b"ALPH" | b"ICCP" | b"ANIM" | b"ANMF") {
            let start = clean.len();
            clean.extend_from_slice(part);
            if length % 2 == 1 {
                clean.push(0);
            }
            // The flags of the parts that go.
            if &head[..4] == b"VP8X" {
                *clean.get_mut(start + 8)? &= !0x0C;
            }
        }
        at = end + length % 2;
    }
    let size = u32::try_from(clean.len() - 8).ok()?;
    clean[4..8].copy_from_slice(&size.to_le_bytes());
    Some(clean)
}

/// Without comments and without what programs add, but for the number of repetitions.
fn gif(bytes: &[u8]) -> Option<Vec<u8>> {
    let table = |flags: u8| if flags & 0x80 == 0 { 0 } else { 3 << ((flags & 7) + 1) };
    // The end of blocks that each say their length, after the one of none.
    let blocks = |mut at: usize| loop {
        let length = usize::from(*bytes.get(at)?);
        at += length + 1;
        if length == 0 {
            return Some(at);
        }
    };
    let mut at = 13 + table(*bytes.get(10)?);
    let mut clean = Vec::with_capacity(bytes.len());
    clean.extend_from_slice(bytes.get(..at)?);
    loop {
        let (end, keep) = match *bytes.get(at)? {
            0x3B => {
                clean.push(0x3B);
                return Some(clean);
            }
            0x2C => (blocks(at + 11 + table(*bytes.get(at + 9)?))?, true),
            0x21 => {
                let program = bytes.get(at + 3..at + 14).is_some_and(|name| name == b"NETSCAPE2.0" || name == b"ANIMEXTS1.0");
                (blocks(at + 2)?, *bytes.get(at + 1)? == 0xF9 || program)
            }
            _ => return None,
        };
        let part = bytes.get(at..end)?;
        if keep {
            clean.extend_from_slice(part);
        }
        at = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageDecoder};
    use std::io::Cursor;

    fn encoded(format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        let picture = image::RgbImage::from_fn(64, 40, |x, y| image::Rgb([(x * 3) as u8, (y * 5) as u8, (x * y) as u8]));
        DynamicImage::ImageRgb8(picture).write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    fn has(bytes: &[u8], word: &str) -> bool {
        bytes.windows(word.len()).any(|part| part == word.as_bytes())
    }

    fn same_pixels(one: &[u8], other: &[u8]) {
        assert_eq!(image::load_from_memory(one).unwrap(), image::load_from_memory(other).unwrap());
    }

    /// An Exif segment with an orientation and, after it, a text that stands for a place.
    fn exif(value: u8) -> Vec<u8> {
        let mut segment = orientation(value).to_vec();
        segment.extend_from_slice(b"GPS 55.75 N");
        segment[3] = (segment.len() - 2) as u8;
        segment
    }

    fn cleaned(format: ImageFormat, bytes: &[u8]) -> Vec<u8> {
        without_metadata(format, bytes).expect("a whole picture")
    }

    #[test]
    fn a_photo_loses_its_place_and_keeps_how_it_stands() {
        let plain = encoded(ImageFormat::Jpeg);
        for (value, kept) in [(6, Orientation::Rotate90), (1, Orientation::NoTransforms)] {
            let mut photo = plain[..2].to_vec();
            photo.extend(exif(value));
            photo.extend_from_slice(b"\xFF\xFE\0\x09private");
            photo.extend_from_slice(b"\xFF\xE5\0\x09private");
            photo.extend_from_slice(&plain[2..]);
            // The video of a live photo.
            photo.extend_from_slice(b"ftypmp42 GPS");
            let clean = cleaned(ImageFormat::Jpeg, &photo);
            assert!(!has(&clean, "GPS") && !has(&clean, "private"));
            let mut decoder = image::codecs::jpeg::JpegDecoder::new(Cursor::new(&clean)).unwrap();
            assert_eq!(decoder.orientation().unwrap(), kept);
            same_pixels(&clean, &plain);
        }
        assert_eq!(cleaned(ImageFormat::Jpeg, &plain), plain);
    }

    #[test]
    fn a_png_loses_its_texts() {
        let plain = encoded(ImageFormat::Png);
        let mut noted = plain[..33].to_vec();
        for name in [b"tEXt", b"iTXt", b"eXIf"] {
            noted.extend_from_slice(&7u32.to_be_bytes());
            noted.extend_from_slice(name);
            noted.extend_from_slice(b"private\0\0\0\0");
        }
        noted.extend_from_slice(&plain[33..]);
        noted.extend_from_slice(b"private");
        assert_eq!(cleaned(ImageFormat::Png, &noted), plain);
    }

    #[test]
    fn a_webp_loses_its_exif_and_stays_readable() {
        let plain = encoded(ImageFormat::WebP);
        let mut noted = b"RIFF\0\0\0\0WEBP".to_vec();
        noted.extend_from_slice(b"VP8X\x0A\0\0\0\x08\0\0\0\x3F\0\0\x27\0\0");
        noted.extend_from_slice(&plain[12..]);
        noted.extend_from_slice(b"EXIF\x07\0\0\0private\0");
        let size = (noted.len() - 8) as u32;
        noted[4..8].copy_from_slice(&size.to_le_bytes());
        noted.extend_from_slice(b"private");
        let clean = cleaned(ImageFormat::WebP, &noted);
        assert!(!has(&clean, "private") && clean[20] == 0);
        assert_eq!(u32::from_le_bytes(clean[4..8].try_into().unwrap()) as usize, clean.len() - 8);
        same_pixels(&clean, &plain);
    }

    #[test]
    fn a_gif_loses_its_notes_and_keeps_its_frames() {
        let plain = encoded(ImageFormat::Gif);
        let table = if plain[10] & 0x80 == 0 { 0 } else { 3 << ((plain[10] & 7) + 1) };
        let mut noted = plain[..13 + table].to_vec();
        noted.extend_from_slice(b"\x21\xFE\x07private\0");
        noted.extend_from_slice(b"\x21\xFF\x0BXMP DataXMP\x07private\0");
        noted.extend_from_slice(&plain[13 + table..]);
        noted.extend_from_slice(b"private");
        let clean = cleaned(ImageFormat::Gif, &noted);
        assert!(!has(&clean, "private"));
        same_pixels(&clean, &plain);
    }

    #[test]
    fn what_is_cut_or_wrong_is_no_whole_picture_and_no_panic() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP, ImageFormat::Gif] {
            let whole = encoded(format);
            assert!(without_metadata(format, &whole).is_some());
            for end in 0..whole.len() {
                assert!(without_metadata(format, &whole[..end]).is_none(), "{format:?} cut at {end}");
            }
            for at in 0..whole.len().min(400) {
                let mut wrong = whole.clone();
                wrong[at] ^= 0xFF;
                let _ = without_metadata(format, &wrong);
            }
        }
    }
}
