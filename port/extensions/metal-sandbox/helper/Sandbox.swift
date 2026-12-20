import CoreImage
import Foundation
import Metal

/// One panel's GPU state: the inputs it loaded (kept while the next run uses them), the outputs of the last run (for
/// the pixel probe) and the libraries it read.
final class Sandbox {
    struct Input {
        let pixels: Pixels
        let texture: MTLTexture
    }

    let device: MTLDevice
    let queue: MTLCommandQueue
    private var inputs: [String: Input] = [:]
    private var lastInputs: [(name: String, input: Input)] = []
    private var lastOutputs: [(name: String, texture: MTLTexture)] = []
    private lazy var ciContext = CIContext(mtlCommandQueue: queue, options: [.workingColorSpace: NSNull(), .outputColorSpace: NSNull(), .cacheIntermediates: false, .workingFormat: NSNumber(value: CIFormat.RGBAh.rawValue)])
    private lazy var sampler: MTLSamplerState = {
        let descriptor = MTLSamplerDescriptor()
        descriptor.minFilter = .linear
        descriptor.magFilter = .linear
        descriptor.sAddressMode = .clampToEdge
        descriptor.tAddressMode = .clampToEdge
        descriptor.normalizedCoordinates = true
        return device.makeSamplerState(descriptor: descriptor)!
    }()

    init(device: MTLDevice, queue: MTLCommandQueue) {
        self.device = device
        self.queue = queue
    }

    func handle(_ request: [String: Any]) -> [String: Any] {
        let id = request["id"] as? Int ?? 0
        do {
            switch request["op"] as? String {
            case "run": return try run(request, id: id)
            case "probe": return probe(request)
            case "release":
                inputs.removeAll()
                lastInputs.removeAll()
                lastOutputs.removeAll()
                return ["ok": true]
            default: return ["ok": false, "stage": "protocol", "error": "Unknown request."]
            }
        } catch let error as SandboxError {
            return ["ok": false, "stage": error.stage, "error": error.message]
        } catch is Cancelled {
            return ["ok": false, "stage": "cancelled", "error": "Cancelled."]
        } catch {
            return ["ok": false, "stage": "run", "error": "\(error)"]
        }
    }

    // MARK: Inputs

    private func loadInput(_ spec: [String: Any]) throws -> (key: String, input: Input, fresh: Bool) {
        let key = spec["key"] as? String ?? ""
        if let cached = inputs[key] { return (key, cached, false) }
        let source = spec["source"] as? [String: Any] ?? [:]
        let pixels: Pixels
        if let file = source["file"] as? String {
            pixels = try Images.load(file)
        } else {
            let width = min(Images.maxSide, max(1, source["width"] as? Int ?? 1024))
            let height = min(Images.maxSide, max(1, source["height"] as? Int ?? 1024))
            pixels = Pixels(width: width, height: height, bytes: try Patterns.make(source["pattern"] as? String ?? "gradient", width: width, height: height))
        }
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm, width: pixels.width, height: pixels.height, mipmapped: false)
        descriptor.usage = [.shaderRead]
        descriptor.storageMode = device.hasUnifiedMemory ? .shared : .managed
        guard let texture = device.makeTexture(descriptor: descriptor) else {
            throw SandboxError(stage: "input", message: "Could not make a \(pixels.width)×\(pixels.height) texture.")
        }
        pixels.bytes.withUnsafeBytes { bytes in
            texture.replace(region: MTLRegionMake2D(0, 0, pixels.width, pixels.height), mipmapLevel: 0, withBytes: bytes.baseAddress!, bytesPerRow: pixels.width * 4)
        }
        let input = Input(pixels: pixels, texture: texture)
        inputs[key] = input
        return (key, input, true)
    }

    private func makeOutput(width: Int, height: Int, renderTarget: Bool) throws -> MTLTexture {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: width, height: height, mipmapped: false)
        descriptor.usage = renderTarget ? [.shaderRead, .shaderWrite, .renderTarget] : [.shaderRead, .shaderWrite]
        descriptor.storageMode = device.hasUnifiedMemory ? .shared : .managed
        guard let texture = device.makeTexture(descriptor: descriptor) else {
            throw SandboxError(stage: "run", message: "Could not make a \(width)×\(height) output texture.")
        }
        return texture
    }

    // MARK: Run

    private func run(_ request: [String: Any], id: Int) throws -> [String: Any] {
        let kind = request["kind"] as? String ?? "compute"
        let name = request["function"] as? String ?? ""
        let iterations = max(1, min(1000, request["iterations"] as? Int ?? 20))
        let previewSide = max(64, min(4096, request["preview"] as? Int ?? 1024))
        let known = Set(request["known"] as? [String] ?? [])

        var loaded: [(name: String, key: String, input: Input, fresh: Bool)] = []
        for spec in request["inputs"] as? [[String: Any]] ?? [] {
            let (key, input, fresh) = try loadInput(spec)
            loaded.append((spec["name"] as? String ?? "", key, input, fresh))
        }
        // Only the inputs this run uses stay in memory.
        let used = Set(loaded.map(\.key))
        inputs = inputs.filter { used.contains($0.key) }
        if Cancellation.shared.isCancelled(id) { throw Cancelled() }

        let size = request["size"] as? [String: Any] ?? [:]
        var width = size["width"] as? Int ?? 0, height = size["height"] as? Int ?? 0
        if let index = size["input"] as? Int, loaded.indices.contains(index) {
            width = loaded[index].input.pixels.width
            height = loaded[index].input.pixels.height
        }
        if width <= 0 || height <= 0 {
            width = loaded.first?.input.pixels.width ?? 1024
            height = loaded.first?.input.pixels.height ?? 1024
        }
        width = min(width, Images.maxSide)
        height = min(height, Images.maxSide)

        let library = try loadLibrary(request["library"] as? String ?? "")
        let samples: [Double]
        let outputs: [(name: String, texture: MTLTexture)]
        if kind == "compute" {
            (samples, outputs) = try runCompute(request, id: id, library: library, name: name, inputs: loaded.map(\.input), width: width, height: height, iterations: iterations)
        } else {
            (samples, outputs) = try runCoreImage(request, id: id, kind: kind, libraryPath: request["library"] as? String ?? "", name: name, inputs: loaded.map(\.input), width: width, height: height, iterations: iterations)
        }
        lastInputs = loaded.map { ($0.name, $0.input) }
        lastOutputs = outputs

        var reply: [String: Any] = ["ok": true, "width": width, "height": height, "device": device.name]
        reply["timing"] = timing(samples)
        reply["inputs"] = loaded.map { item -> [String: Any] in
            var entry: [String: Any] = ["name": item.name, "key": item.key, "width": item.input.pixels.width, "height": item.input.pixels.height]
            if !known.contains(item.key) || item.fresh {
                entry.merge(Images.preview(item.input.pixels, maxSide: previewSide)) { $1 }
            }
            return entry
        }
        reply["outputs"] = try outputs.map { output -> [String: Any] in
            var entry: [String: Any] = ["name": output.name, "width": width, "height": height]
            entry.merge(Images.preview(try readPixels(output.texture), maxSide: previewSide)) { $1 }
            return entry
        }
        return reply
    }

    private var libraries: [String: (Date, MTLLibrary)] = [:]

    private func loadLibrary(_ path: String) throws -> MTLLibrary {
        let modified = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date) ?? Date()
        if let (date, library) = libraries[path], date == modified { return library }
        do {
            let library = try device.makeLibrary(URL: URL(fileURLWithPath: path))
            libraries = [path: (modified, library)]
            return library
        } catch {
            throw SandboxError(stage: "library", message: "The Metal library did not load: \(error.localizedDescription)")
        }
    }

    private func constantValues(_ request: [String: Any]) -> MTLFunctionConstantValues {
        let values = MTLFunctionConstantValues()
        for constant in request["constants"] as? [[String: Any]] ?? [] {
            guard let index = constant["index"] as? Int, let typeName = constant["type"] as? String,
                  let type = Sandbox.dataTypes[typeName], let (base, rows, _) = Pack.shape(type) else { continue }
            var bytes = [UInt8](repeating: 0, count: 16)
            bytes.withUnsafeMutableBytes { buffer in
                let values = components(constant["value"])
                for row in 0..<min(rows, values.count) {
                    Pack.store(values[row], base: base, into: buffer, at: row * Pack.size(base))
                }
            }
            bytes.withUnsafeBytes { values.setConstantValue($0.baseAddress!, type: type, index: index) }
        }
        return values
    }

    static let dataTypes: [String: MTLDataType] = [
        "bool": .bool, "int": .int, "uint": .uint, "short": .short, "ushort": .ushort, "char": .char, "uchar": .uchar,
        "float": .float, "half": .half, "float2": .float2, "float3": .float3, "float4": .float4,
        "int2": .int2, "int3": .int3, "int4": .int4, "uint2": .uint2, "uint3": .uint3, "uint4": .uint4,
        "half2": .half2, "half3": .half3, "half4": .half4, "bool2": .bool2, "bool3": .bool3, "bool4": .bool4,
    ]

    private func makeFunction(_ library: MTLLibrary, name: String, request: [String: Any]) throws -> MTLFunction {
        guard library.functionNames.contains(name) else {
            throw SandboxError(stage: "function", message: "The library has no function \(name).")
        }
        do {
            return try library.makeFunction(name: name, constantValues: constantValues(request))
        } catch {
            throw SandboxError(stage: "function", message: "\(name) did not specialize: \(error.localizedDescription). Set its function constants in the panel.")
        }
    }

    private func runCompute(_ request: [String: Any], id: Int, library: MTLLibrary, name: String, inputs: [Input], width: Int, height: Int, iterations: Int) throws -> ([Double], [(name: String, texture: MTLTexture)]) {
        let function = try makeFunction(library, name: name, request: request)
        var reflection: MTLComputePipelineReflection?
        let pipeline: MTLComputePipelineState
        do {
            pipeline = try device.makeComputePipelineState(function: function, options: [.bindingInfo], reflection: &reflection)
        } catch {
            throw SandboxError(stage: "pipeline", message: "The compute pipeline for \(name) failed: \(error.localizedDescription)")
        }
        let slots = request["inputs"] as? [[String: Any]] ?? []
        let outputSpecs = request["outputs"] as? [[String: Any]] ?? []
        let outputs = try outputSpecs.map { spec in (name: spec["name"] as? String ?? "", slot: spec["slot"] as? Int ?? 0, texture: try makeOutput(width: width, height: height, renderTarget: false)) }
        guard !outputs.isEmpty else { throw SandboxError(stage: "run", message: "\(name) writes no texture.") }
        var values: [Int: Any] = [:]
        for param in request["params"] as? [[String: Any]] ?? [] {
            if let slot = param["slot"] as? Int { values[slot] = param["value"] }
        }
        var buffers: [(slot: Int, bytes: [UInt8])] = []
        for case let binding as MTLBufferBinding in reflection?.bindings ?? [] where binding.type == .buffer {
            buffers.append((binding.index, Pack.bytes(for: binding, value: values[binding.index])))
        }
        let samplers = request["samplers"] as? [Int] ?? []
        let threads = MTLSize(width: pipeline.threadExecutionWidth, height: max(1, pipeline.maxTotalThreadsPerThreadgroup / pipeline.threadExecutionWidth), depth: 1)
        let grid = MTLSize(width: width, height: height, depth: 1)

        // The first run warms the pipeline and is not counted.
        var samples: [Double] = []
        let started = Date()
        for iteration in 0...iterations {
            if Cancellation.shared.isCancelled(id) { throw Cancelled() }
            guard let commands = queue.makeCommandBuffer(), let encoder = commands.makeComputeCommandEncoder() else {
                throw SandboxError(stage: "run", message: "Could not make a command buffer.")
            }
            encoder.setComputePipelineState(pipeline)
            for (index, spec) in slots.enumerated() where index < inputs.count {
                encoder.setTexture(inputs[index].texture, index: spec["slot"] as? Int ?? index)
            }
            for output in outputs { encoder.setTexture(output.texture, index: output.slot) }
            for slot in samplers { encoder.setSamplerState(sampler, index: slot) }
            for buffer in buffers {
                buffer.bytes.withUnsafeBytes { bytes in
                    if bytes.count <= 4096 {
                        encoder.setBytes(bytes.baseAddress!, length: bytes.count, index: buffer.slot)
                    } else {
                        encoder.setBuffer(device.makeBuffer(bytes: bytes.baseAddress!, length: bytes.count), offset: 0, index: buffer.slot)
                    }
                }
            }
            if device.supportsFamily(.apple4) || device.supportsFamily(.mac2) {
                encoder.dispatchThreads(grid, threadsPerThreadgroup: threads)
            } else {
                encoder.dispatchThreadgroups(MTLSize(width: (width + threads.width - 1) / threads.width, height: (height + threads.height - 1) / threads.height, depth: 1), threadsPerThreadgroup: threads)
            }
            encoder.endEncoding()
            commands.commit()
            commands.waitUntilCompleted()
            if let error = commands.error {
                throw SandboxError(stage: "run", message: "The GPU stopped the kernel: \(error.localizedDescription)")
            }
            if iteration > 0 { samples.append((commands.gpuEndTime - commands.gpuStartTime) * 1000) }
            // A slow kernel gets fewer samples instead of a frozen panel.
            if iteration >= 3, Date().timeIntervalSince(started) > 3 { break }
        }
        try synchronize(outputs.map(\.texture))
        return (samples, outputs.map { ($0.name, $0.texture) })
    }

    private func runCoreImage(_ request: [String: Any], id: Int, kind: String, libraryPath: String, name: String, inputs: [Input], width: Int, height: Int, iterations: Int) throws -> ([Double], [(name: String, texture: MTLTexture)]) {
        let data = try Data(contentsOf: URL(fileURLWithPath: libraryPath))
        // Metal textures start at the top row and Core Image images at the bottom: flip each input upright, as an
        // app's CIImage of a camera buffer is, and render the result back flipped.
        let images = inputs.map { input -> CIImage in
            let image = CIImage(mtlTexture: input.texture, options: [.colorSpace: NSNull()])!
            return image.transformed(by: CGAffineTransform(scaleX: 1, y: -1).translatedBy(x: 0, y: -image.extent.height))
        }
        var arguments: [Any] = []
        for argument in request["arguments"] as? [[String: Any]] ?? [] {
            if let index = argument["image"] as? Int {
                guard images.indices.contains(index) else { throw SandboxError(stage: "input", message: "Input \(index + 1) is missing.") }
                arguments.append(images[index])
                continue
            }
            let values = components(argument["value"]).map { CGFloat($0) }
            switch values.count {
            case 0: arguments.append(NSNumber(value: 0))
            case 1: arguments.append(NSNumber(value: Double(values[0])))
            default: arguments.append(CIVector(values: values, count: values.count))
            }
        }
        let extent = CGRect(x: 0, y: 0, width: width, height: height)
        let inputExtent = images.reduce(CGRect.null) { $0.union($1.extent) }
        let roi = inputExtent.isNull ? extent : inputExtent
        let image: CIImage?
        do {
            switch kind {
            case "ci-color":
                image = try CIColorKernel(functionName: name, fromMetalLibraryData: data).apply(extent: extent, arguments: arguments)
            case "ci-warp":
                guard let source = images.first else { throw SandboxError(stage: "input", message: "A warp kernel needs an input image.") }
                image = try CIWarpKernel(functionName: name, fromMetalLibraryData: data).apply(extent: extent, roiCallback: { _, _ in roi }, image: source, arguments: arguments)
            default:
                image = try CIKernel(functionName: name, fromMetalLibraryData: data).apply(extent: extent, roiCallback: { _, _ in roi }, arguments: arguments)
            }
        } catch let error as SandboxError {
            throw error
        } catch {
            throw SandboxError(stage: "function", message: "Core Image did not load \(name): \(error.localizedDescription)")
        }
        guard let image else {
            throw SandboxError(stage: "run", message: "Core Image returned no image for \(name): check the number and types of its arguments.")
        }
        let output = try makeOutput(width: width, height: height, renderTarget: true)
        var samples: [Double] = []
        let started = Date()
        for iteration in 0...iterations {
            if Cancellation.shared.isCancelled(id) { throw Cancelled() }
            guard let commands = queue.makeCommandBuffer() else { throw SandboxError(stage: "run", message: "Could not make a command buffer.") }
            let destination = CIRenderDestination(mtlTexture: output, commandBuffer: commands)
            destination.colorSpace = nil
            destination.isFlipped = true
            let task = try ciContext.startTask(toRender: image, from: extent, to: destination, at: .zero)
            if commands.status == .notEnqueued { commands.commit() }
            commands.waitUntilCompleted()
            let info = try task.waitUntilCompleted()
            if let error = commands.error {
                throw SandboxError(stage: "run", message: "The GPU stopped the kernel: \(error.localizedDescription)")
            }
            let gpu = commands.gpuEndTime - commands.gpuStartTime
            if iteration > 0 { samples.append((gpu > 0 ? gpu : info.kernelExecutionTime) * 1000) }
            if iteration >= 3, Date().timeIntervalSince(started) > 3 { break }
        }
        try synchronize([output])
        return (samples, [(name: "Output", texture: output)])
    }

    private func synchronize(_ textures: [MTLTexture]) throws {
        guard !device.hasUnifiedMemory, let commands = queue.makeCommandBuffer(), let blit = commands.makeBlitCommandEncoder() else { return }
        for texture in textures { blit.synchronize(resource: texture) }
        blit.endEncoding()
        commands.commit()
        commands.waitUntilCompleted()
    }

    private func timing(_ samples: [Double]) -> [String: Any] {
        let sorted = samples.sorted()
        guard !sorted.isEmpty else { return ["count": 0] }
        func percentile(_ p: Double) -> Double { sorted[min(sorted.count - 1, Int((Double(sorted.count - 1) * p).rounded()))] }
        return ["count": sorted.count, "median": percentile(0.5), "p90": percentile(0.9), "min": sorted[0], "max": sorted[sorted.count - 1]]
    }

    private func readHalfs(_ texture: MTLTexture, x: Int, y: Int, width: Int, height: Int) -> [UInt16] {
        var halves = [UInt16](repeating: 0, count: width * height * 4)
        halves.withUnsafeMutableBytes { bytes in
            texture.getBytes(bytes.baseAddress!, bytesPerRow: width * 8, from: MTLRegionMake2D(x, y, width, height), mipmapLevel: 0)
        }
        return halves
    }

    private func readPixels(_ texture: MTLTexture) throws -> Pixels {
        Images.bytes(fromHalf: readHalfs(texture, x: 0, y: 0, width: texture.width, height: texture.height), width: texture.width, height: texture.height)
    }

    // MARK: Probe

    /// The exact values at a pixel of the output, and at the same relative place in each input.
    private func probe(_ request: [String: Any]) -> [String: Any] {
        guard let first = lastOutputs.first?.texture else { return ["ok": false, "stage": "probe", "error": "Nothing has run yet."] }
        let x = max(0, min(first.width - 1, request["x"] as? Int ?? 0))
        let y = max(0, min(first.height - 1, request["y"] as? Int ?? 0))
        var values: [[String: Any]] = []
        for (name, input) in lastInputs {
            let ix = min(input.pixels.width - 1, x * input.pixels.width / first.width)
            let iy = min(input.pixels.height - 1, y * input.pixels.height / first.height)
            let index = (iy * input.pixels.width + ix) * 4
            let rgba = (0..<4).map { Double(input.pixels.bytes[index + $0]) / 255 }
            values.append(["name": name, "role": "input", "x": ix, "y": iy, "rgba": rgba])
        }
        for (name, texture) in lastOutputs {
            let rgba = Images.floats(fromHalf: readHalfs(texture, x: x, y: y, width: 1, height: 1)).map { Double($0) }
            values.append(["name": name, "role": "output", "x": x, "y": y, "rgba": rgba])
        }
        return ["ok": true, "x": x, "y": y, "values": values]
    }
}
