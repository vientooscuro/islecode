//! Takes the metadata out of an encoded picture and leaves its pixels as they are: where and with what a photo was taken
//! is nobody's business but the user's. A part that cannot be read stays as it is, for the provider to judge.
use image::{ImageFormat, metadata::Orientation};

pub(super) fn without_metadata(format: ImageFormat, bytes: Vec<u8>) -> Vec<u8> {
    match format {
        ImageFormat::Jpeg => jpeg(&bytes),
        ImageFormat::Png => png(&bytes),
        ImageFormat::WebP => webp(&bytes).unwrap_or(bytes),
        // A GIF has no place for Exif.
        _ => bytes,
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

/// Without Exif, XMP, the notes of Photoshop and comments, and without what stands after the picture: phones put a video
/// or a second picture there, with metadata of its own.
fn jpeg(bytes: &[u8]) -> Vec<u8> {
    let mut clean = Vec::with_capacity(bytes.len());
    let mut at = 2;
    clean.extend_from_slice(&bytes[..bytes.len().min(at)]);
    while let Some([0xFF, marker]) = bytes.get(at..at + 2) {
        match marker {
            // A filling byte before a marker.
            0xFF => {
                at += 1;
                continue;
            }
            0xD9 => {
                clean.extend_from_slice(&[0xFF, 0xD9]);
                return clean;
            }
            _ => {}
        }
        let length = bytes.get(at + 2..at + 4).map_or(0, |length| usize::from(u16::from_be_bytes([length[0], length[1]])));
        let Some(segment) = bytes.get(at..at + 2 + length).filter(|_| length >= 2) else { break };
        match marker {
            0xE1 => {
                let value = segment[4..].strip_prefix(EXIF).and_then(Orientation::from_exif_chunk);
                if let Some(value) = value.filter(|value| *value != Orientation::NoTransforms) {
                    clean.extend_from_slice(&orientation(value.to_exif()));
                }
            }
            0xED | 0xFE => {}
            _ => clean.extend_from_slice(segment),
        }
        at += segment.len();
        if *marker == 0xDA {
            // The pixels run to the next marker. In them 0xFF comes with a zero or a restart number.
            let marker = |pair: &[u8]| pair[0] == 0xFF && !matches!(pair[1], 0 | 0xD0..=0xD7 | 0xFF);
            let end = bytes[at..].windows(2).position(marker).map_or(bytes.len(), |end| at + end);
            clean.extend_from_slice(&bytes[at..end]);
            at = end;
        }
    }
    clean.extend_from_slice(&bytes[at.min(bytes.len())..]);
    clean
}

fn png(bytes: &[u8]) -> Vec<u8> {
    let mut clean = Vec::with_capacity(bytes.len());
    let mut at = 8;
    clean.extend_from_slice(&bytes[..bytes.len().min(at)]);
    while let Some(head) = bytes.get(at..at + 8) {
        let length = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
        let Some(chunk) = length.checked_add(12).and_then(|length| bytes.get(at..at.checked_add(length)?)) else { break };
        if !matches!(&head[4..], b"tEXt" | b"zTXt" | b"iTXt" | b"eXIf" | b"tIME") {
            clean.extend_from_slice(chunk);
        }
        at += chunk.len();
        if &head[4..] == b"IEND" {
            return clean;
        }
    }
    clean.extend_from_slice(&bytes[at.min(bytes.len())..]);
    clean
}

/// None where its parts do not add up.
fn webp(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut clean = Vec::with_capacity(bytes.len());
    clean.extend_from_slice(bytes.get(..12)?);
    let mut at = 12;
    while at < bytes.len() {
        let head = bytes.get(at..at + 8)?;
        let length = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
        let end = at.checked_add(8)?.checked_add(length)?;
        let start = clean.len();
        match &head[..4] {
            b"EXIF" | b"XMP " => {}
            name => {
                clean.extend_from_slice(bytes.get(at..end)?);
                if length % 2 == 1 {
                    clean.push(0);
                }
                // The flags of the parts that go.
                if name == b"VP8X" {
                    *clean.get_mut(start + 8)? &= !0x0C;
                }
            }
        }
        at = end + length % 2;
    }
    let size = u32::try_from(clean.len() - 8).ok()?;
    clean[4..8].copy_from_slice(&size.to_le_bytes());
    Some(clean)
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

    #[test]
    fn a_photo_loses_its_place_and_keeps_how_it_stands() {
        let plain = encoded(ImageFormat::Jpeg);
        for (value, kept) in [(6, Orientation::Rotate90), (1, Orientation::NoTransforms)] {
            let mut photo = plain[..2].to_vec();
            photo.extend(exif(value));
            photo.extend_from_slice(b"\xFF\xFE\0\x09private");
            photo.extend_from_slice(&plain[2..]);
            // The video of a live photo.
            photo.extend_from_slice(b"ftypmp42 GPS");
            let clean = without_metadata(ImageFormat::Jpeg, photo);
            assert!(!has(&clean, "GPS") && !has(&clean, "private"));
            let mut decoder = image::codecs::jpeg::JpegDecoder::new(Cursor::new(&clean)).unwrap();
            assert_eq!(decoder.orientation().unwrap(), kept);
            same_pixels(&clean, &plain);
        }
        assert_eq!(without_metadata(ImageFormat::Jpeg, plain.clone()), plain);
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
        assert_eq!(without_metadata(ImageFormat::Png, noted), plain);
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
        let clean = without_metadata(ImageFormat::WebP, noted);
        assert!(!has(&clean, "private") && clean[20] == 0);
        assert_eq!(u32::from_le_bytes(clean[4..8].try_into().unwrap()) as usize, clean.len() - 8);
        same_pixels(&clean, &plain);
    }

    #[test]
    fn what_is_cut_or_wrong_passes_without_a_panic() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let whole = encoded(format);
            for end in 0..whole.len() {
                let cut = without_metadata(format, whole[..end].to_vec());
                assert!(cut.len() <= whole.len());
            }
            for at in 0..whole.len().min(400) {
                let mut wrong = whole.clone();
                wrong[at] ^= 0xFF;
                without_metadata(format, wrong);
            }
        }
    }
}
