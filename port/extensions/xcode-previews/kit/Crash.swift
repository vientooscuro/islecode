import Darwin
import Foundation

// A crash of the preview's own code kills the process, so the app writes where it died before it goes: one line per
// frame, "<address> <image base> <image path>", which the editor symbolicates with atos against the build's debug info.
private var crashDescriptor: Int32 = -1

private func handleCrash(_ signal: Int32) {
    var frames = [UnsafeMutableRawPointer?](repeating: nil, count: 64)
    let count = backtrace(&frames, 64)
    _ = withVaList([Int(signal)]) { vdprintf(crashDescriptor, "signal %d\n", $0) }
    for index in 0..<Int(count) {
        guard let address = frames[index] else { continue }
        var info = Dl_info()
        guard dladdr(address, &info) != 0, let name = info.dli_fname, let base = info.dli_fbase else { continue }
        _ = withVaList([UInt(bitPattern: address), UInt(bitPattern: base), name]) { vdprintf(crashDescriptor, "frame %lx %lx %s\n", $0) }
    }
    Darwin.signal(signal, SIG_DFL)
    raise(signal)
}

func installCrashHandler() {
    guard let path = ProcessInfo.processInfo.environment["RSPREVIEW_CRASH"] else { return }
    crashDescriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard crashDescriptor >= 0 else { return }
    for signal in [SIGILL, SIGTRAP, SIGSEGV, SIGBUS, SIGABRT, SIGFPE] {
        Darwin.signal(signal, handleCrash)
    }
}
