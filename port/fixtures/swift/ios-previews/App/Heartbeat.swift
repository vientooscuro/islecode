enum Heartbeat {
    nonisolated(unsafe) static var beats = 0

    // A breakpoint here pauses the app with its screen showing: the view hierarchy is read from that state.
    static func tick() {
        beats += 1
    }
}
