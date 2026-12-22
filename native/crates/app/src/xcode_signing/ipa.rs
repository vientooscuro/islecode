//! The Info.plist of the app in an `.ipa`. App Store Connect, altool and this reader have to agree on which one that is,
//! so an archive that two readers could take differently is refused. Only the list of files and one entry are read.

use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::os::unix::fs::FileExt;

use icu_normalizer::DecomposingNormalizerBorrowed;

const MAX_DIRECTORY: u64 = 64 << 20;
const MAX_INFO: u64 = 1 << 20;
const END: &[u8] = b"PK\x05\x06";
const END_64: &[u8] = b"PK\x06\x06";
const LOCATOR_64: &[u8] = b"PK\x06\x07";
const ENTRY: &[u8] = b"PK\x01\x02";
const LOCAL: &[u8] = b"PK\x03\x04";

struct Entry {
    name: String,
    directory: bool,
    link: bool,
    flags: u16,
    method: u16,
    crc: u32,
    packed: u64,
    size: u64,
    offset: u64,
}

fn number(bytes: &[u8], at: usize, size: usize) -> Option<u64> {
    let bytes = bytes.get(at..at.checked_add(size)?)?;
    Some(bytes.iter().rev().fold(0, |value, byte| value << 8 | u64::from(*byte)))
}

fn read_at(file: &File, at: u64, length: u64) -> Option<Vec<u8>> {
    let mut bytes = vec![0; usize::try_from(length).ok()?];
    file.read_exact_at(&mut bytes, at).ok()?;
    Some(bytes)
}

/// A name as a disk or a reader that ignores case and Unicode form may see it. Upper case first: it takes the long s, the
/// sharp s and the ligatures to plain letters.
fn folded(name: &str) -> String {
    DecomposingNormalizerBorrowed::new_nfd().normalize(&name.to_uppercase().to_lowercase()).into_owned()
}

/// The bytes of `Payload/<one app>.app/Info.plist`.
pub fn info_plist(file: &File) -> Result<Vec<u8>, String> {
    let entries = directory(file).ok_or("The build is no readable .ipa.")?;
    let refuse = |what: &str| Err(format!("The build is refused: {what}."));
    let mut names = HashSet::new();
    let mut apps = HashSet::new();
    for entry in &entries {
        let parts: Vec<&str> = entry.name.trim_end_matches('/').split('/').collect();
        if entry.name.starts_with('/') || entry.name.contains(['\\', '\0']) || parts.iter().any(|part| matches!(*part, "" | "." | "..")) {
            return refuse("it has a file with an forbidden name");
        }
        let name = parts.join("/");
        if !names.insert(folded(&name)) {
            return refuse("two of its files have the same name");
        }
        if parts[0].eq_ignore_ascii_case("Payload") {
            if parts[0] != "Payload" || parts.len() == 1 && !entry.directory {
                return refuse("its Payload is no plain folder");
            }
            if let Some(app) = parts.get(1) {
                apps.insert(*app);
            }
            if entry.link && parts.len() <= 3 {
                return refuse("its app or Info.plist is a link");
            }
        }
    }
    let app = match apps.into_iter().collect::<Vec<_>>()[..] {
        [app] if app.ends_with(".app") && app.len() > 4 => app,
        _ => return refuse("Payload does not hold exactly one app"),
    };
    let name = format!("Payload/{app}/Info.plist");
    let Some(info) = entries.iter().find(|entry| entry.name == name && !entry.directory) else { return refuse("its app has no Info.plist") };
    contents(file, info).ok_or_else(|| "The Info.plist of the build cannot be read.".into())
}

/// The central directory, which is what a reader goes by. Anything out of the ordinary gives None.
fn directory(file: &File) -> Option<Vec<Entry>> {
    let length = file.metadata().ok()?.len();
    // Only an end record without a comment, as the last bytes of the file: then there is nothing to search for, and no
    // reader can find another one.
    let end_at = length.checked_sub(22)?;
    let end = read_at(file, end_at, 22)?;
    if !end.starts_with(END) || number(&end, 20, 2)? != 0 {
        return None;
    }
    let short = [(10, 2), (12, 4), (16, 4)].map(|(at, size)| (number(&end, at, size), (1u64 << (8 * size)) - 1));
    let [(Some(count), count_max), (Some(size), size_max), (Some(offset), offset_max)] = short else { return None };
    let full = count == count_max || size == size_max || offset == offset_max;
    let before = match end_at.checked_sub(20) {
        Some(at) => read_at(file, at, 20)?,
        None => Vec::new(),
    };
    let locator = Some(&before[..]).filter(|bytes| bytes.starts_with(LOCATOR_64));
    // One disk, which holds all entries.
    if number(&end, 4, 4)? != 0 || number(&end, 8, 2)? != count || full != locator.is_some() {
        return None;
    }
    let (count, size, offset, directory_end) = match locator {
        None => (count, size, offset, end_at),
        Some(locator) => {
            let at = number(locator, 8, 8)?;
            // The record without additions, right before its locator.
            if at.checked_add(56 + 20)? != end_at || number(locator, 4, 4)? != 0 || number(locator, 16, 4)? != 1 {
                return None;
            }
            let record = read_at(file, at, 56)?;
            let wide = [number(&record, 32, 8)?, number(&record, 40, 8)?, number(&record, 48, 8)?];
            // A reader that looks at the short values has to find the same ones.
            let same = [(count, count_max), (size, size_max), (offset, offset_max)].into_iter().zip(wide).all(|((short, max), wide)| short == max || short == wide);
            if !record.starts_with(END_64) || number(&record, 4, 8)? != 44 || number(&record, 16, 8)? != 0 || number(&record, 24, 8)? != wide[0] || !same {
                return None;
            }
            (wide[0], wide[1], wide[2], at)
        }
    };
    if size > MAX_DIRECTORY || offset.checked_add(size)? != directory_end {
        return None;
    }
    let bytes = read_at(file, offset, size)?;
    let mut entries = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let header = bytes.get(at..at + 46)?;
        let field = |at, size| number(header, at, size);
        let (name, extra, comment) = (field(28, 2)? as usize, field(30, 2)? as usize, field(32, 2)? as usize);
        if !header.starts_with(ENTRY) {
            return None;
        }
        let text = String::from_utf8(bytes.get(at + 46..at + 46 + name)?.to_vec()).ok()?;
        let more = bytes.get(at + 46 + name..at + 46 + name + extra)?;
        let (mut size, mut packed, mut offset) = (field(24, 4)?, field(20, 4)?, field(42, 4)?);
        wide(more, [&mut size, &mut packed, &mut offset])?;
        let mode = field(38, 4)? >> 16;
        entries.push(Entry { directory: text.ends_with('/'), link: mode & 0o170000 == 0o120000, name: text, flags: field(8, 2)? as u16, method: field(10, 2)? as u16, crc: field(16, 4)? as u32, packed, size, offset });
        at += 46 + name + extra + comment;
    }
    (entries.len() as u64 == count).then_some(entries)
}

/// The zip64 values, only for the fields that are full, in their fixed order. None also for a field that renames the entry.
fn wide(mut extra: &[u8], fields: [&mut u64; 3]) -> Option<()> {
    let mut wide: Option<&[u8]> = None;
    while extra.len() >= 4 {
        let size = number(extra, 2, 2)? as usize;
        let body = extra.get(4..4 + size)?;
        if extra.starts_with(&[1, 0]) && wide.replace(body).is_some() {
            return None;
        }
        // The Unicode Path field, a second name for the entry.
        if extra.starts_with(&[0x75, 0x70]) {
            return None;
        }
        extra = &extra[4 + size..];
    }
    if !extra.is_empty() {
        return None;
    }
    let mut at = 0;
    for field in fields.into_iter().filter(|field| **field == 0xffff_ffff) {
        *field = number(wide?, at, 8)?;
        at += 8;
    }
    Some(())
}

fn contents(file: &File, entry: &Entry) -> Option<Vec<u8>> {
    // An encrypted entry, or one that is too long for an Info.plist.
    if entry.flags & 1 != 0 || entry.size > MAX_INFO || entry.packed > MAX_INFO {
        return None;
    }
    let header = read_at(file, entry.offset, 30)?;
    let name = number(&header, 26, 2)?;
    // The local header has to name the same file.
    if !header.starts_with(LOCAL) || read_at(file, entry.offset + 30, name)? != entry.name.as_bytes() || number(&header, 8, 2)? != u64::from(entry.method) {
        return None;
    }
    let packed = read_at(file, entry.offset + 30 + name + number(&header, 28, 2)?, entry.packed)?;
    let bytes = match entry.method {
        0 => packed,
        8 => {
            let mut bytes = Vec::new();
            flate2::read::DeflateDecoder::new(&packed[..]).take(entry.size + 1).read_to_end(&mut bytes).ok()?;
            bytes
        }
        _ => return None,
    };
    let mut crc = flate2::Crc::new();
    crc.update(&bytes);
    (bytes.len() as u64 == entry.size && crc.sum() == entry.crc).then_some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(files: &[(&str, &[u8])], change: impl FnOnce(&mut Vec<u8>)) -> Result<Vec<u8>, String> {
        let path = std::env::temp_dir().join(format!("rscode-ipa-{}-{:?}.ipa", std::process::id(), std::thread::current().id()));
        let mut bytes = exthost::zip::write_stored(files);
        change(&mut bytes);
        std::fs::write(&path, bytes).unwrap();
        let result = info_plist(&File::open(&path).unwrap());
        std::fs::remove_file(path).unwrap();
        result
    }

    const INFO: (&str, &[u8]) = ("Payload/A.app/Info.plist", b"right");

    #[test]
    fn takes_the_one_app_and_not_the_ones_inside_it() {
        let files = [("Payload/A.app/Watch/W.app/Info.plist", &b"watch"[..]), INFO, ("Payload/A.app/PlugIns/[x]*.appex/Info.plist", b"widget"), ("SwiftSupport/a", b"")];
        assert_eq!(read(&files, |_| {}), Ok(b"right".to_vec()));
    }

    #[test]
    fn refuses_what_two_readers_could_take_differently() {
        for (other, reason) in [
            ("Payload/A.app/Info.plist", "same name"),
            ("Payload/a.app/info.PLIST", "same name"),
            ("payload/B.app/Info.plist", "Payload"),
            ("Payload/B.app/Info.plist", "exactly one app"),
            ("Payload/notes.txt", "exactly one app"),
            ("Payload/A.app/x/../Info.plist", "forbidden name"),
            ("Payload/A.app//Info.plist", "forbidden name"),
            ("Payload/A.app/./Info.plist", "forbidden name"),
            ("/Payload/A.app/Info.plist", "forbidden name"),
            ("Payload\\A.app\\Info.plist", "forbidden name"),
        ] {
            for files in [[INFO, (other, b"wrong")], [(other, b"wrong"), INFO]] {
                assert!(read(&files, |_| {}).unwrap_err().contains(reason), "{other}");
            }
        }
        // The same letters in two Unicode forms.
        let forms = [INFO, ("Payload/A.app/\u{e9}", &b""[..]), ("Payload/A.app/e\u{301}", b"")];
        assert!(read(&forms, |_| {}).unwrap_err().contains("same name"));
        // Letters that only a full case mapping makes the same: the long s, a ligature, the Kelvin sign.
        assert!(read(&[INFO, ("Payload/A.app/Info.pli\u{17f}t", b"wrong")], |_| {}).unwrap_err().contains("same name"));
        assert!(read(&[INFO, ("Payload/A.app/Info.pli\u{fb06}", b"wrong")], |_| {}).unwrap_err().contains("same name"));
        assert_eq!(folded("\u{212a}\u{df}\u{fb01}"), "kssfi");
        assert!(read(&[("Payload/A.app/Info.pli\u{17f}t", b"wrong")], |_| {}).unwrap_err().contains("no Info.plist"));
        assert!(read(&[("Payload/A.app/x", b"")], |_| {}).unwrap_err().contains("no Info.plist"));
    }

    #[test]
    fn refuses_links_other_local_names_and_broken_entries() {
        let find = |bytes: &[u8], text: &[u8]| bytes.windows(text.len()).position(|part| part == text).unwrap();
        // The mode of the first central entry: a symbolic link.
        assert!(read(&[INFO], |bytes| { let at = find(bytes, ENTRY); bytes[at + 40..at + 42].copy_from_slice(&0o120777u16.to_le_bytes()) }).unwrap_err().contains("link"));
        assert!(read(&[INFO], |bytes| { let at = find(bytes, b"Payload"); bytes[at + 8] = b'B' }).is_err(), "the local header names another app");
        assert!(read(&[INFO], |bytes| { let at = find(bytes, b"right"); bytes[at] = b'x' }).is_err(), "the checksum");
        assert!(read(&[INFO], |bytes| { let at = find(bytes, ENTRY); bytes[at + 8] |= 1 }).is_err(), "encrypted");
        assert!(read(&[INFO], |bytes| { let end = find(bytes, END); let record = bytes[end..].to_vec(); bytes[end + 20..end + 22].copy_from_slice(&22u16.to_le_bytes()); bytes.extend(record) }).is_err(), "two ends");
        assert!(read(&[INFO, ("Payload/A.app/x", b"")], |bytes| { let end = find(bytes, END); bytes[end + 10] = 1 }).is_err(), "the count");
        assert!(read(&[], |bytes| bytes.truncate(10)).is_err());
    }

    #[test]
    fn the_end_record_is_the_end_of_the_file() {
        for length in [1usize, 65535] {
            let comment = |bytes: &mut Vec<u8>| {
                let end = bytes.len() - 22;
                bytes[end + 20..end + 22].copy_from_slice(&(length as u16).to_le_bytes());
                bytes.extend(vec![b' '; length]);
            };
            assert!(read(&[INFO], comment).is_err(), "a comment of {length}");
            assert!(read(&[INFO], |bytes| { widen(bytes, false, |_, _| {}); comment(bytes) }).is_err(), "a locator behind a comment of {length}");
        }
        assert!(read(&[INFO], |bytes| bytes.push(0)).is_err(), "a byte after the record");
        assert!(read(&[INFO], |bytes| { let end = bytes.len() - 22; bytes[end + 20] = 1 }).is_err(), "a comment that is not there");
    }

    /// The end of the archive written again with ZIP64 records before it, and `fields` of the short one full.
    fn widen(bytes: &mut Vec<u8>, full: bool, change: impl FnOnce(&mut [u8], &mut [u8])) {
        let end = bytes.windows(4).rposition(|part| part == END).unwrap();
        let mut short = bytes.split_off(end);
        let [count, size, offset] = [(10, 2), (12, 4), (16, 4)].map(|(at, size)| number(&short, at, size).unwrap());
        let mut record = [END_64, &44u64.to_le_bytes(), &[45, 0, 45, 0], &[0; 8]].concat();
        [count, count, size, offset].iter().for_each(|value| record.extend(value.to_le_bytes()));
        if full {
            short[16..20].fill(0xff);
        }
        change(&mut record, &mut short);
        let locator = [LOCATOR_64, &[0; 4], &(end as u64).to_le_bytes(), &1u32.to_le_bytes()].concat();
        bytes.extend([record, locator, short].concat());
    }

    #[test]
    fn zip64_has_to_be_needed_and_to_say_the_same() {
        assert_eq!(read(&[INFO], |bytes| widen(bytes, true, |_, _| {})), Ok(b"right".to_vec()));
        assert!(read(&[INFO], |bytes| widen(bytes, false, |_, _| {})).is_err(), "a locator that nothing asks for");
        assert!(read(&[INFO], |bytes| widen(bytes, true, |_, short| short[12] ^= 1)).is_err(), "another size");
        assert!(read(&[INFO], |bytes| widen(bytes, true, |_, short| (short[8], short[10]) = (2, 2))).is_err(), "another count");
        assert!(read(&[INFO], |bytes| widen(bytes, true, |record, _| record[24] = 2)).is_err(), "two counts in the record");
        // Full fields without the records.
        assert!(read(&[INFO], |bytes| { let end = bytes.len() - 22; bytes[end + 16..end + 20].fill(0xff) }).is_err());
    }

    #[test]
    fn nothing_lies_between_the_directory_and_the_end() {
        assert!(read(&[INFO], |bytes| { let end = bytes.len() - 22; bytes.splice(end..end, *b"gap") ; }).is_err());
        // Another directory in front, where a reader that counts back from the end would look.
        assert!(read(&[INFO], |bytes| { let end = bytes.len() - 22; let size = number(bytes, end + 12, 4).unwrap() as usize; let copy = bytes[end - size..end].to_vec(); bytes.splice(end..end, copy); }).is_err());
    }

    #[test]
    fn a_second_name_in_an_extra_field_is_refused() {
        let with = |id: [u8; 2]| {
            read(&[INFO], |bytes| {
                let end = bytes.len() - 22;
                let at = number(bytes, end + 16, 4).unwrap() as usize;
                let extra = [&id[..], &[5, 0], &[1, 0, 0, 0, 0]].concat();
                bytes.splice(end..end, extra.iter().copied());
                bytes[at + 30] = 9;
                let end = bytes.len() - 22;
                let size = number(bytes, end + 12, 4).unwrap() as u32 + 9;
                bytes[end + 12..end + 16].copy_from_slice(&size.to_le_bytes());
            })
        };
        assert_eq!(with(*b"UT"), Ok(b"right".to_vec()), "a time is no name");
        assert!(with([0x75, 0x70]).is_err());
    }

    /// The two writers of macOS: ditto, whose archives Xcode's exports look like, and zip.
    #[test]
    fn takes_the_archives_of_ditto_and_zip() {
        let folder = std::env::temp_dir().join(format!("rscode-ipa-tools-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        let app = folder.join("Payload/Ünï [App].app");
        std::fs::create_dir_all(app.join("Frameworks/Kit.framework")).unwrap();
        let info = "<plist>right</plist>\n".repeat(50);
        std::fs::write(app.join("Info.plist"), &info).unwrap();
        std::fs::write(app.join("Frameworks/Kit.framework/Info.plist"), "kit").unwrap();
        std::os::unix::fs::symlink("Kit.framework", app.join("Frameworks/Link")).unwrap();
        for (tool, args) in [("/usr/bin/ditto", &["-c", "-k", "--sequesterRsrc", "--keepParent", "Payload", "a.ipa"][..]), ("/usr/bin/zip", &["-qry", "c.ipa", "Payload"])] {
            assert!(std::process::Command::new(tool).args(args).current_dir(&folder).status().unwrap().success());
            let file = args.iter().find(|arg| arg.ends_with(".ipa")).unwrap();
            assert!(info_plist(&File::open(folder.join(file)).unwrap()) == Ok(info.clone().into_bytes()), "{tool} {args:?}");
        }
        std::fs::remove_dir_all(folder).unwrap();
    }

    /// RSCODE_IPAS=<path>[:<path>...]: builds that a real xcodebuild exported. Only whether they are taken is told.
    #[test]
    #[ignore = "needs exported builds of the machine"]
    fn takes_real_exports() {
        let paths = std::env::var("RSCODE_IPAS").unwrap();
        for (index, path) in paths.split(':').enumerate() {
            let result = info_plist(&File::open(path).unwrap());
            assert!(result.is_ok_and(|info| plist::from_bytes::<plist::Value>(&info).is_ok()), "build {index}");
        }
    }
}
