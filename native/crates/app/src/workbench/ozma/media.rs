//! OzmaCRM FormControl.vue, qrcode/QRCode.vue and barcode/BarCodePrint.vue.
//! Encode once per value. Paint adjacent modules as single runs with pixel-aligned edges.

use barcoders::sym::{codabar::Codabar, code39::Code39, code128::Code128, ean_supp::EANSUPP, ean8::EAN8, ean13::EAN13, tf::TF};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use gpui::{AnyElement, Bounds, Image, ImageFormat, SharedString, canvas, div, fill, img, point, prelude::*, px, rgb, size};
use qrcodegen::{QrCode, QrCodeEcc};
use serde_json::Value;
use std::{io::Cursor, sync::Arc};

#[derive(Clone)]
pub(super) struct Media(Content);

#[derive(Clone)]
enum Content {
    Code(Arc<Code>),
    Image(Arc<Image>),
    Message(&'static str),
}

struct Code {
    modules: u16,
    runs: Vec<(u16, u16, u16)>,
    caption: Option<SharedString>,
}

pub(super) fn prepare(control: &str, value: &Value, entity: &Value, format: Option<&str>) -> Option<Media> {
    if value.is_null() || value.as_str() == Some("") {
        return None;
    }
    let content = match control {
        "static_image" => {
            let src = value.as_str()?;
            if src.starts_with("https://") || src.starts_with("http://") {
                Content::Message("External Image")
            } else {
                image_data(src)
                    .map(|image| Content::Image(Arc::new(image)))
                    .unwrap_or(Content::Message("Unsupported Image"))
            }
        }
        "qrcode" => qr(value, entity).map(|code| Content::Code(Arc::new(code))).unwrap_or(Content::Message("Invalid QR Code")),
        "barcode" => {
            let text = match value {
                Value::String(s) if s.len() <= 128 => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return Some(Media(Content::Message("Invalid Barcode"))),
            };
            barcode(text, format.filter(|s| !s.is_empty()).unwrap_or("CODE128"))
                .map(|code| Content::Code(Arc::new(code)))
                .unwrap_or(Content::Message("Cannot Print Barcode"))
        }
        _ => return None,
    };
    Some(Media(content))
}

pub(super) const MAX_IMAGE_SOURCE: usize = 4 * 1024 * 1024;

fn image_source(src: &str) -> Option<(image::ImageReader<Cursor<Vec<u8>>>, ImageFormat)> {
    // Never pass a database string to img as a path, URL or SVG. Inspect the header
    // before giving the compressed bytes to GPUI's asynchronous image decoder.
    if src.len() > MAX_IMAGE_SOURCE {
        return None;
    }
    let (header, encoded) = src.split_once(',')?;
    let (format, native) = match header {
        "data:image/png;base64" => (image::ImageFormat::Png, ImageFormat::Png),
        "data:image/jpeg;base64" | "data:image/jpg;base64" => (image::ImageFormat::Jpeg, ImageFormat::Jpeg),
        "data:image/gif;base64" => (image::ImageFormat::Gif, ImageFormat::Gif),
        "data:image/webp;base64" => (image::ImageFormat::WebP, ImageFormat::Webp),
        _ => return None,
    };
    Some((bounded_raster(STANDARD.decode(encoded).ok()?, format)?, native))
}

pub(super) fn bounded_raster(bytes: Vec<u8>, format: image::ImageFormat) -> Option<image::ImageReader<Cursor<Vec<u8>>>> {
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes.as_slice()), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(32 * 1024 * 1024);
    reader.limits(limits.clone());
    let (w, h) = reader.into_dimensions().ok()?;
    if w == 0 || h == 0 || w > 4096 || h > 4096 || w * h > 4 * 1024 * 1024 {
        return None;
    }
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    Some(reader)
}

pub(super) fn thumbnail(src: &str) -> Option<std::sync::Arc<gpui::RenderImage>> {
    let (reader, _) = image_source(src)?;
    let image = reader.decode().ok()?;
    let mut pixels = if image.width() > 720 || image.height() > 320 {
        image.thumbnail(720, 320)
    } else {
        image
    }
    .into_rgba8();
    for pixel in pixels.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(gpui::RenderImage::new([image::Frame::new(pixels)])))
}

fn image_data(src: &str) -> Option<Image> {
    let (reader, native) = image_source(src)?;
    // A static_image never needs animation. Limit decoding to one frame before handing it to GPUI.
    if matches!(native, ImageFormat::Gif | ImageFormat::Webp) {
        let mut png = Cursor::new(Vec::new());
        reader.decode().ok()?.write_to(&mut png, image::ImageFormat::Png).ok()?;
        return Some(Image::from_bytes(ImageFormat::Png, png.into_inner()));
    }
    Some(Image::from_bytes(native, reader.into_inner().into_inner()))
}

fn qr(value: &Value, entity: &Value) -> Option<Code> {
    let schema = entity["schema"].as_str()?;
    let name = entity["name"].as_str()?;
    if [schema, name].iter().any(|s| s.is_empty() || s.len() > 255 || s.contains('/')) {
        return None;
    }
    let data = format!("1/{schema}/{name}/{}", value.as_i64()?);
    let qr = QrCode::encode_text(&data, QrCodeEcc::Medium).ok()?;
    let modules = qr.size() as u16;
    let mut code = Code {
        modules: modules + 8,
        runs: Vec::new(),
        caption: None,
    };
    for y in 0..modules {
        code.row(y + 4, 4, (0..modules).map(|x| qr.get_module(x.into(), y.into())));
    }
    Some(code)
}

fn check_digit(text: &mut String, length: usize) -> Option<()> {
    if !(length - 1..=length).contains(&text.len()) || !text.bytes().all(|d| d.is_ascii_digit()) {
        return None;
    }
    let sum = text
        .bytes()
        .take(length - 1)
        .rev()
        .enumerate()
        .map(|(i, d)| u32::from(d - b'0') * if i % 2 == 0 { 3 } else { 1 })
        .sum::<u32>();
    let digit = char::from_digit((10 - sum % 10) % 10, 10)?;
    if text.len() < length {
        text.push(digit);
    } else if !text.ends_with(digit) {
        return None;
    }
    Some(())
}

fn code128(text: &str, format: &str) -> Option<Vec<u8>> {
    // barcoders requires explicit code set designators. Restrict them to
    // transitions we insert so encoded data matches the printed caption.
    if !text.is_ascii() {
        return None;
    }
    let data = match format {
        "CODE128A" => format!("À{text}"),
        "CODE128B" => format!("Ɓ{text}"),
        "CODE128C" => format!("Ć{text}"),
        _ => {
            let mut data = String::new();
            let mut tail = text;
            let mut set = None;
            while !tail.is_empty() {
                let pairs = tail.bytes().take_while(|d| d.is_ascii_digit()).count() / 2;
                let (next, len) = if pairs >= 2 || (pairs == 1 && set.is_none()) {
                    ('Ć', 2 * pairs)
                } else if tail.as_bytes()[0] < 32 || (set == Some('À') && tail.as_bytes()[0] < 96) || (set == Some('Ć') && tail.bytes().all(|b| b < 96)) {
                    ('À', 1)
                } else {
                    ('Ɓ', 1)
                };
                if set != Some(next) {
                    data.push(next);
                    set = Some(next);
                }
                data.push_str(&tail[..len]);
                tail = &tail[len..];
            }
            data
        }
    };
    Some(Code128::new(data).ok()?.encode())
}

// UPC-E encodes six digits with parity derived from the expanded UPC-A check digit.
fn upce(text: &mut String) -> Option<Vec<u8>> {
    if !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (system, digits) = match text.len() {
        6 => ("0", text.as_str()),
        8 if text.starts_with(['0', '1']) => (&text[..1], &text[1..7]),
        _ => return None,
    };
    let mut expanded = match digits.as_bytes()[5] {
        b'0'..=b'2' => format!("{system}{}{}0000{}", &digits[..2], &digits[5..], &digits[2..5]),
        b'3' => format!("{system}{}00000{}", &digits[..3], &digits[3..5]),
        b'4' => format!("{system}{}00000{}", &digits[..4], &digits[4..5]),
        _ => format!("{system}{}0000{}", &digits[..5], &digits[5..]),
    };
    check_digit(&mut expanded, 12)?;
    let check = expanded.as_bytes()[11] - b'0';
    let label = format!("{system}{digits}{check}");
    if text.len() == 8 && *text != label {
        return None;
    }
    let even = [0b111000, 0b110100, 0b110010, 0b110001, 0b101100, 0b100110, 0b100011, 0b101010, 0b101001, 0b100101][check as usize];
    let mut bits: Vec<u8> = vec![1, 0, 1];
    for (i, digit) in digits.bytes().enumerate() {
        let odd: u8 = [0x0d, 0x19, 0x13, 0x3d, 0x23, 0x31, 0x2f, 0x3b, 0x37, 0x0b][usize::from(digit - b'0')];
        let reverse = (even & (32 >> i) != 0) ^ (system == "1");
        bits.extend((0..7).map(|shift| if reverse { 1 - (odd >> shift & 1) } else { odd >> (6 - shift) & 1 }));
    }
    bits.extend([0, 1, 0, 1, 0, 1]);
    *text = label;
    Some(bits)
}

fn msi(text: &mut String, format: &str) -> Option<Vec<u8>> {
    if !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    for pair in format.as_bytes()[3..].chunks_exact(2) {
        let modulus = if pair == b"11" { 11 } else { 10 };
        let sum = text
            .bytes()
            .rev()
            .enumerate()
            .map(|(i, b)| {
                let n = u32::from(b - b'0');
                if modulus == 11 {
                    n * (2 + i as u32 % 6)
                } else if i % 2 == 0 {
                    2 * n / 10 + 2 * n % 10
                } else {
                    n
                }
            })
            .sum::<u32>();
        text.push_str(&((modulus - sum % modulus) % modulus).to_string());
    }
    let mut bits = vec![1, 1, 0];
    for digit in text.bytes() {
        for shift in (0..4).rev() {
            bits.extend([1, (digit - b'0') >> shift & 1, 0]);
        }
    }
    bits.extend([1, 0, 0, 1]);
    Some(bits)
}

fn pharmacode(text: &str) -> Option<Vec<u8>> {
    let n = text.parse::<u32>().ok().filter(|n| (3..=131070).contains(n))? + 1;
    let mut bits = Vec::new();
    // The digits after the leading one are the thin and thick bars.
    for bit in (0..n.ilog2()).rev() {
        if !bits.is_empty() {
            bits.extend([0, 0]);
        }
        bits.push(1);
        if n & (1 << bit) != 0 {
            bits.extend([1, 1]);
        }
    }
    Some(bits)
}

// Code 93 has four distinct shift symbols, including in check positions.
// barcoders 2.0 maps the last two to the same character, so use symbol indices.
fn code93(text: &str, full: bool) -> Option<Vec<u8>> {
    const SYMBOLS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%";
    const PATTERNS: [u16; 48] = [
        0x114, 0x148, 0x144, 0x142, 0x128, 0x124, 0x122, 0x150, 0x112, 0x10a, 0x1a8, 0x1a4, 0x1a2, 0x194, 0x192, 0x18a, 0x168, 0x164, 0x162, 0x134, 0x11a, 0x158, 0x14c, 0x146,
        0x12c, 0x116, 0x1b4, 0x1b2, 0x1ac, 0x1a6, 0x196, 0x19a, 0x16c, 0x166, 0x136, 0x13a, 0x12e, 0x1d4, 0x1d2, 0x1ca, 0x16e, 0x176, 0x1ae, 0x126, 0x1da, 0x1d6, 0x132, 0x15e,
    ];
    let mut symbols = Vec::new();
    for byte in text.bytes() {
        if let Some(i) = SYMBOLS.iter().position(|b| *b == byte) {
            symbols.push(i);
        } else if full {
            let (shift, letter) = match byte {
                0 => (44, b'U'),
                1..=26 => (43, b'A' + byte - 1),
                27..=31 => (44, b'A' + byte - 27),
                33..=47 => (45, b'A' + byte - 33),
                58 => (45, b'Z'),
                59..=63 => (44, b'F' + byte - 59),
                64 => (44, b'V'),
                91..=95 => (44, b'K' + byte - 91),
                96 => (44, b'W'),
                b'a'..=b'z' => (46, byte.to_ascii_uppercase()),
                123..=127 => (44, b'P' + byte - 123),
                _ => return None,
            };
            symbols.extend([shift, usize::from(letter - b'A') + 10]);
        } else {
            return None;
        }
    }
    for period in [20, 15] {
        let checksum = symbols.iter().rev().enumerate().map(|(i, v)| v * (1 + i % period)).sum::<usize>() % 47;
        symbols.push(checksum);
    }
    let mut bits = vec![];
    for symbol in [47].into_iter().chain(symbols).chain([47]) {
        bits.extend((0..9).rev().map(|shift| ((PATTERNS[symbol] >> shift) & 1) as u8));
    }
    bits.push(1);
    Some(bits)
}

fn barcode(mut text: String, format: &str) -> Option<Code> {
    if text.is_empty() || text.len() > 128 || format.len() > 24 {
        return None;
    }
    let format = format.to_ascii_uppercase();
    let bits = match format.as_str() {
        "CODE128" | "CODE128A" | "CODE128B" | "CODE128C" => code128(&text, &format)?,
        "CODE39" => {
            text.make_ascii_uppercase();
            Code39::new(&text).ok()?.encode()
        }
        "CODE93" | "CODE93FULLASCII" => code93(&text, format == "CODE93FULLASCII")?,
        "EAN13" => {
            check_digit(&mut text, 13)?;
            EAN13::new(&text).ok()?.encode()
        }
        "EAN8" => {
            check_digit(&mut text, 8)?;
            EAN8::new(&text).ok()?.encode()
        }
        "EAN2" if text.len() == 2 => EANSUPP::new(&text).ok()?.encode(),
        "EAN5" if text.len() == 5 => EANSUPP::new(&text).ok()?.encode(),
        "UPC" | "UPCA" => {
            check_digit(&mut text, 12)?;
            EAN13::new(format!("0{text}")).ok()?.encode()
        }
        "UPCE" => upce(&mut text)?,
        "MSI" | "MSI10" | "MSI11" | "MSI1010" | "MSI1110" => msi(&mut text, &format)?,
        "PHARMACODE" => pharmacode(&text)?,
        "ITF" if text.len().is_multiple_of(2) => TF::interleaved(&text).ok()?.encode(),
        "ITF14" => {
            check_digit(&mut text, 14)?;
            TF::interleaved(&text).ok()?.encode()
        }
        "CODABAR" => {
            text.make_ascii_uppercase();
            let guard = |c: char| matches!(c, 'A'..='D');
            let data = if text.starts_with(guard) && text.ends_with(guard) && text.len() > 2 {
                let wrapped = text.clone();
                text = text[1..text.len() - 1].to_owned();
                wrapped
            } else {
                format!("A{text}A")
            };
            if text.contains(guard) {
                return None;
            }
            Codabar::new(data).ok()?.encode()
        }
        _ => return None,
    };
    let mut code = Code {
        modules: bits.len() as u16 + 20,
        runs: Vec::new(),
        caption: Some(text.into()),
    };
    code.row(0, 10, bits.into_iter().map(|bit| bit == 1));
    Some(code)
}

impl Code {
    fn row(&mut self, y: u16, offset: u16, bits: impl Iterator<Item = bool>) {
        let mut start = None;
        for (i, bit) in bits.chain([false]).enumerate() {
            let x = i as u16 + offset;
            if bit {
                start.get_or_insert(x);
            } else if let Some(left) = start.take() {
                self.runs.push((left, x, y));
            }
        }
    }
}

impl Media {
    pub(super) fn render(&self, height: f32) -> AnyElement {
        let height = height.max(1.);
        let code = match &self.0 {
            Content::Image(image) => {
                return img(image.clone())
                    .w_full()
                    .h(px(height))
                    .with_fallback(|| div().child("Invalid Image").into_any_element())
                    .into_any_element();
            }
            Content::Message(text) => return div().truncate().child(*text).into_any_element(),
            Content::Code(code) => code,
        };
        let barcode = code.caption.is_some();
        let width = if barcode { f32::from(code.modules) * 2. } else { height };
        let mut frame = div()
            .flex()
            .flex_col()
            .items_center()
            .overflow_hidden()
            .w(px(width))
            .max_w_full()
            .h(px(height))
            .rounded(px(if barcode { 8. } else { 4. }))
            .bg(rgb(0xffffff))
            .text_color(rgb(0));
        let data = code.clone();
        frame = frame.child(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, _| {
                    let scale = window.scale_factor();
                    let w = f32::from(bounds.size.width) * scale;
                    let h = f32::from(bounds.size.height) * scale;
                    let unit = (if barcode { w } else { w.min(h) }) / f32::from(data.modules);
                    let span = unit * f32::from(data.modules);
                    let x = f32::from(bounds.left()) * scale + (w - span) * 0.5;
                    let y = f32::from(bounds.top()) * scale + if barcode { h * 0.08 } else { (h - span) * 0.5 };
                    for &(start, end, row) in &data.runs {
                        let left = (x + f32::from(start) * unit).round();
                        let top = (y + f32::from(row) * unit).round();
                        let right = (x + f32::from(end) * unit).round();
                        let bottom = if barcode { (y + h * 0.88).round() } else { (y + f32::from(row + 1) * unit).round() };
                        if bottom > top && right > left {
                            window.paint_quad(fill(
                                Bounds::new(point(px(left / scale), px(top / scale)), size(px((right - left) / scale), px((bottom - top) / scale))),
                                rgb(0),
                            ));
                        }
                    }
                },
            )
            .w_full()
            .flex_1(),
        );
        if let Some(caption) = &code.caption
            && height >= 52.
        {
            let size = (height * 0.15).clamp(11., 20.);
            frame = frame.child(
                div()
                    .max_w_full()
                    .truncate()
                    .font_family("Menlo")
                    .text_size(px(size))
                    .line_height(px(size * 1.2))
                    .pb(px(size * 0.5))
                    .child(caption.clone()),
            );
        }
        frame.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn qr_has_the_crm_reference_payload_and_four_module_margin() {
        let code = qr(&json!(42), &json!({"schema":"crm","name":"orders"})).unwrap();
        let expected = QrCode::encode_text("1/crm/orders/42", QrCodeEcc::Medium).unwrap();
        assert_eq!(i32::from(code.modules), expected.size() + 8);
        for y in 0..code.modules {
            for x in 0..code.modules {
                let dark = code.runs.iter().any(|&(start, end, row)| row == y && (start..end).contains(&x));
                assert_eq!(dark, expected.get_module(i32::from(x) - 4, i32::from(y) - 4));
            }
        }
    }

    #[test]
    fn qr_on_a_joined_id_targets_the_actual_subentity() {
        let mut page = super::super::model::records::tests::writable();
        let employee = json!({"schema":"crm","name":"employee"});
        page["info"]["domains"]["2"]["computed"] = json!({"ref":{"entity":{"schema":"crm","name":"person"},"name":"id"},"idColumn":4});
        page["info"]["columns"][2]["valueType"] = json!({"type":"int"});
        page["result"]["rows"] = json!([{"domainId":2,"mainId":9,"entityIds":{"4":{"id":17,"subEntity":employee}},"values":[{},{},{"value":17}]}]);
        page["result"]["rows"][0]["attributes"]["control"] = "qrcode".into();
        let model = super::super::model::Model::parse(&page).unwrap();
        let Some(Media(Content::Code(code))) = &model.rows[0][2].media else { panic!() };
        assert_eq!(code.runs, qr(&json!(17), &employee).unwrap().runs);
    }

    #[test]
    fn numeric_barcodes_preserve_leading_zeros_and_validate_check_digits() {
        let upc = barcode("03600029145".into(), "UPC").unwrap();
        assert_eq!(upc.caption.as_deref(), Some("036000291452"));
        assert_eq!(upc.modules, 115);
        let compact = barcode("425261".into(), "UPCE").unwrap();
        assert_eq!(compact.caption.as_deref(), Some("04252614"));
        assert_eq!(compact.modules, 71);
        assert!(barcode("036000291459".into(), "UPC").is_none());
        assert!(barcode("123".into(), "CODE128C").is_none());
        assert!(barcode("123".into(), "Unknown").is_none());
        let Media(Content::Code(default)) = prepare("barcode", &json!(1234), &Value::Null, None).unwrap() else {
            panic!()
        };
        assert_eq!(default.runs, barcode("1234".into(), "CODE128C").unwrap().runs);
    }

    #[test]
    fn full_ascii_and_numeric_special_formats() {
        assert_eq!(code93("a", true).unwrap().len(), 55);
        assert!(code93("a", false).is_none());
        assert_eq!(pharmacode("5"), Some(vec![1, 1, 1, 0, 0, 1]));
        assert_eq!(barcode("123456".into(), "MSI10").unwrap().caption.as_deref(), Some("1234566"));
    }

    #[test]
    fn animated_input_is_reduced_to_a_single_static_frame() {
        let mut bytes = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut bytes);
            for red in [255, 0] {
                encoder
                    .encode_frame(image::Frame::new(image::RgbaImage::from_pixel(1, 1, image::Rgba([red, 0, 0, 255]))))
                    .unwrap();
            }
        }
        let src = format!("data:image/gif;base64,{}", STANDARD.encode(bytes));
        let image = image_data(&src).unwrap();
        assert_eq!(image.format(), ImageFormat::Png);
        assert_eq!(image::load_from_memory(image.bytes()).unwrap().to_rgba8()[(0, 0)][0], 255);
    }

    #[test]
    fn images_require_bounded_inline_raster_data() {
        let mut png = Cursor::new(Vec::new());
        image::RgbaImage::new(1, 1).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let src = format!("data:image/png;base64,{}", STANDARD.encode(png.into_inner()));
        assert_eq!(image_data(&src).unwrap().format(), ImageFormat::Png);
        for rejected in [
            "data:image/svg+xml;base64,PHN2Zy8+",
            "data:image/png;base64,PHN2Zy8+",
            "file:///image.png",
            "https://example.org/photo.png",
        ] {
            assert!(image_data(rejected).is_none());
        }
    }
}
