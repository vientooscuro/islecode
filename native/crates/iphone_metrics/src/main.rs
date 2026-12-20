#![forbid(unsafe_code)]

// macOS packages this helper next to the Xcode extension. The editor never links the device stack.
#[cfg(target_os = "macos")]
mod device;

#[cfg(target_os = "macos")]
#[tokio::main(flavor = "current_thread")]
async fn main() {
    if let Err(error) = device::sample().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("iPhone metrics require macOS.");
    std::process::exit(1);
}
