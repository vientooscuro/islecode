// Inputs for a latency run that satisfy the model's constraints: the default (or smallest allowed) shape and image size,
// filled with deterministic noise so that no run is faster for a constant input. Optional inputs are left out.
import CoreML
import CoreVideo
import Foundation

struct Noise {
    private var state: UInt64 = 0x9E37_79B9_7F4A_7C15

    mutating func next() -> Float {
        state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return Float(state >> 40) / Float(1 << 24)
    }
}

/// IEEE 754 half from a float in [0, 1), without the Float16 type (not on x86_64 macOS).
func halfBits(_ value: Float) -> UInt16 {
    let bits = value.bitPattern
    let sign = UInt16((bits >> 16) & 0x8000)
    let exponent = Int((bits >> 23) & 0xFF) - 127 + 15
    let mantissa = bits & 0x7F_FFFF
    if exponent <= 0 {
        return sign
    }
    if exponent >= 31 {
        return sign | 0x7C00
    }
    return sign | UInt16(exponent << 10) | UInt16(mantissa >> 13)
}

func inputShape(_ constraint: MLMultiArrayConstraint) -> [Int] {
    let shape = constraint.shapeConstraint
    switch shape.type {
    case .enumerated:
        if constraint.shape.isEmpty, let first = shape.enumeratedShapes.first {
            return first.map { max($0.intValue, 1) }
        }
    case .range:
        let ranges = shape.sizeRangeForDimension.map { $0.rangeValue }
        if constraint.shape.count == ranges.count, !constraint.shape.isEmpty {
            return zip(constraint.shape, ranges).map { value, range in
                let size = value.intValue
                return size >= range.location ? size : max(range.location, 1)
            }
        }
        return ranges.map { max($0.location, 1) }
    default: break
    }
    return constraint.shape.map { max($0.intValue, 1) }
}

func makeArray(_ constraint: MLMultiArrayConstraint, noise: inout Noise) throws -> MLMultiArray {
    let shape = inputShape(constraint)
    let array = try MLMultiArray(shape: shape.map { NSNumber(value: $0) }, dataType: constraint.dataType)
    let count = array.count
    let pointer = array.dataPointer
    switch constraint.dataType {
    case .float32:
        let values = pointer.bindMemory(to: Float.self, capacity: count)
        for index in 0 ..< count { values[index] = noise.next() }
    case .double:
        let values = pointer.bindMemory(to: Double.self, capacity: count)
        for index in 0 ..< count { values[index] = Double(noise.next()) }
    case .int32:
        // Integer inputs are often indices or token ids: zero is always in range.
        pointer.initializeMemory(as: Int32.self, repeating: 0, count: count)
    default:
        if #available(macOS 12.0, *), constraint.dataType == .float16 {
            let values = pointer.bindMemory(to: UInt16.self, capacity: count)
            for index in 0 ..< count { values[index] = halfBits(noise.next()) }
        } else {
            throw HelperError(code: "input-failed", message: "No generated value for a multi-array of \(arrayDataType(constraint.dataType)).")
        }
    }
    return array
}

func imageSize(_ constraint: MLImageConstraint) -> (Int, Int) {
    let size = constraint.sizeConstraint
    switch size.type {
    case .enumerated:
        if constraint.pixelsWide > 0, constraint.pixelsHigh > 0 {
            return (constraint.pixelsWide, constraint.pixelsHigh)
        }
        if let first = size.enumeratedImageSizes.first {
            return (first.pixelsWide, first.pixelsHigh)
        }
    case .range:
        let wide = size.pixelsWideRange
        let high = size.pixelsHighRange
        let width = constraint.pixelsWide >= wide.location && constraint.pixelsWide > 0 ? constraint.pixelsWide : max(wide.location, 1)
        let height = constraint.pixelsHigh >= high.location && constraint.pixelsHigh > 0 ? constraint.pixelsHigh : max(high.location, 1)
        return (width, height)
    default: break
    }
    return (max(constraint.pixelsWide, 1), max(constraint.pixelsHigh, 1))
}

func makePixelBuffer(_ constraint: MLImageConstraint, noise: inout Noise) throws -> CVPixelBuffer {
    let (width, height) = imageSize(constraint)
    var buffer: CVPixelBuffer?
    let attributes: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [:], kCVPixelBufferMetalCompatibilityKey as String: true]
    let status = CVPixelBufferCreate(kCFAllocatorDefault, width, height, constraint.pixelFormatType, attributes as CFDictionary, &buffer)
    guard status == kCVReturnSuccess, let buffer else {
        throw HelperError(code: "input-failed", message: "A \(width)×\(height) \(pixelFormatName(constraint.pixelFormatType)) image buffer could not be made (\(status)).")
    }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    if let base = CVPixelBufferGetBaseAddress(buffer) {
        let bytes = CVPixelBufferGetBytesPerRow(buffer) * height
        let pointer = base.bindMemory(to: UInt8.self, capacity: bytes)
        for index in 0 ..< bytes { pointer[index] = UInt8(noise.next() * 255) }
    }
    return buffer
}

/// One input feature value per required input; the second element names what was made, for the report.
func makeInputs(_ description: MLModelDescription) throws -> (MLDictionaryFeatureProvider, [[String: Any]]) {
    var noise = Noise()
    var values: [String: MLFeatureValue] = [:]
    var made: [[String: Any]] = []
    for name in description.inputDescriptionsByName.keys.sorted() {
        let feature = description.inputDescriptionsByName[name]!
        if feature.isOptional {
            continue
        }
        switch feature.type {
        case .multiArray:
            guard let constraint = feature.multiArrayConstraint else { continue }
            let array = try makeArray(constraint, noise: &noise)
            values[name] = MLFeatureValue(multiArray: array)
            made.append(["name": name, "kind": "multiArray", "shape": array.shape.map { $0.intValue }])
        case .image:
            guard let constraint = feature.imageConstraint else { continue }
            let buffer = try makePixelBuffer(constraint, noise: &noise)
            values[name] = MLFeatureValue(pixelBuffer: buffer)
            made.append(["name": name, "kind": "image", "width": CVPixelBufferGetWidth(buffer), "height": CVPixelBufferGetHeight(buffer), "pixelFormat": pixelFormatName(constraint.pixelFormatType)])
        case .int64:
            values[name] = MLFeatureValue(int64: 0)
            made.append(["name": name, "kind": "int64"])
        case .double:
            values[name] = MLFeatureValue(double: 0.5)
            made.append(["name": name, "kind": "double"])
        case .string:
            values[name] = MLFeatureValue(string: "")
            made.append(["name": name, "kind": "string"])
        case .sequence:
            let type = feature.sequenceConstraint?.valueDescription.type ?? .int64
            values[name] = MLFeatureValue(sequence: type == .string ? MLSequence(strings: []) : MLSequence(int64s: []))
            made.append(["name": name, "kind": "sequence"])
        case .dictionary:
            values[name] = try MLFeatureValue(dictionary: [:])
            made.append(["name": name, "kind": "dictionary"])
        default:
            throw HelperError(code: "input-failed", message: "No generated value for input \(name) of type \(feature.type.rawValue).")
        }
    }
    return (try MLDictionaryFeatureProvider(dictionary: values), made)
}
