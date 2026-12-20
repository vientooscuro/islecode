// The Render Compare helper: one process per panel, JSON lines on stdin and stdout.
// A request is {"id": n, "op": "...", ...}; the answer is {"id": n, "result": {...}} or {"id": n, "error": "..."},
// with {"id": n, "progress": {...}} lines before it for long work. {"op": "cancel", "target": n} stops request n
// at its next band or frame. Closing stdin ends the process.
import Foundation

setvbuf(stdout, nil, _IOFBF, 1 << 16)
signal(SIGPIPE, SIG_IGN)
Server().run()
