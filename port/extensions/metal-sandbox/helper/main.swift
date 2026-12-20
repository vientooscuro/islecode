// The Metal Sandbox helper: one process per sandbox panel, JSON lines on stdin and stdout (lib/helper-client.js).
// Requests run one at a time on a work queue; `cancel` is read on the main thread while a run is in flight, so a newer
// run never waits for the samples of an older one.
import Foundation
import Metal

guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
    Output.send(["ready": false, "error": "This Mac has no Metal device."])
    exit(1)
}

let sandbox = Sandbox(device: device, queue: queue)
let work = DispatchQueue(label: "metal-sandbox.work")
Output.send(["ready": true, "device": device.name])

while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { continue }
    let id = request["id"] as? Int ?? 0
    switch request["op"] as? String {
    case "cancel":
        Cancellation.shared.cancel(request["target"] as? Int ?? id)
    case "quit":
        exit(0)
    default:
        work.async {
            var reply = autoreleasepool { sandbox.handle(request) }
            reply["id"] = id
            Output.send(reply)
            Cancellation.shared.finish(id)
        }
    }
}
// The extension host closed the pipe: finish what it asked for, then leave.
work.sync {}
exit(0)
