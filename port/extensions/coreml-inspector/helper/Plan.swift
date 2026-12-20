// MLComputePlan (macOS 14.4): per operation of an ML program, or per layer of a neural network, the device Core ML
// prefers on this Mac, the devices that support it and, for a program's operations, the estimated share of the cost.
// The rows go back raw, [type, preferred, supported, cost or null, name, function]; lib/plan.js does the sums.
import CoreML
import Foundation

let maxPlanRows = 500_000

@available(macOS 14.4, *)
func deviceName(_ device: MLComputeDevice) -> String {
    switch device {
    case .cpu: return "cpu"
    case .gpu: return "gpu"
    case .neuralEngine: return "neuralEngine"
    @unknown default: return "other"
    }
}

@available(macOS 14.4, *)
func computePlan(_ url: URL, units: MLComputeUnits, context: Context) throws -> [String: Any] {
    let configuration = MLModelConfiguration()
    configuration.computeUnits = units
    let start = DispatchTime.now().uptimeNanoseconds
    let plan: MLComputePlan
    do {
        plan = try blocking { try await MLComputePlan.load(contentsOf: url, configuration: configuration) }
    } catch {
        throw HelperError(code: "load-failed", message: describeError(error))
    }
    let loadMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
    var rows: [[Any]] = []
    var truncated = false
    var structures: [String] = []

    func add(_ row: [Any]) -> Bool {
        if rows.count >= maxPlanRows {
            truncated = true
            return false
        }
        rows.append(row)
        return true
    }

    func usage(_ value: MLComputePlan.DeviceUsage?) -> (Any, [String]) {
        guard let value else { return (NSNull(), []) }
        return (deviceName(value.preferred), value.supported.map(deviceName))
    }

    func walk(block: MLModelStructure.Program.Block, function: String) throws {
        for operation in block.operations {
            try context.checkCancelled()
            let (preferred, supported) = usage(plan.deviceUsage(for: operation))
            let cost: Any = plan.estimatedCost(of: operation).map { $0.weight } ?? NSNull()
            guard add([operation.operatorName, preferred, supported, cost, operation.outputs.first?.name ?? "", function]) else { return }
            for nested in operation.blocks {
                try walk(block: nested, function: function)
            }
        }
    }

    func walk(structure: MLModelStructure, prefix: String) throws {
        switch structure {
        case .program(let program):
            structures.append("program")
            for name in program.functions.keys.sorted() {
                try walk(block: program.functions[name]!.block, function: prefix + name)
            }
        case .neuralNetwork(let network):
            structures.append("neuralNetwork")
            for layer in network.layers {
                try context.checkCancelled()
                let (preferred, supported) = usage(plan.deviceUsage(for: layer))
                guard add([layer.type, preferred, supported, NSNull(), layer.name, prefix]) else { return }
            }
        case .pipeline(let pipeline):
            structures.append("pipeline")
            for (index, model) in pipeline.subModels.enumerated() {
                let name = index < pipeline.subModelNames.count ? pipeline.subModelNames[index] : "model\(index)"
                try walk(structure: model, prefix: prefix.isEmpty ? name + "/" : prefix + name + "/")
            }
        case .unsupported:
            structures.append("unsupported")
        @unknown default:
            structures.append("unsupported")
        }
    }

    try walk(structure: plan.modelStructure, prefix: "")
    return ["loadMs": loadMs, "structure": structures.first ?? "unsupported", "structures": structures, "rows": rows, "truncated": truncated]
}
