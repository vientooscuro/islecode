// A loaded model's MLModelDescription in the shape lib/spec.js gives a specification's, so the page draws both alike.
import CoreML
import CoreVideo
import Foundation

func arrayDataType(_ type: MLMultiArrayDataType) -> String {
    switch type {
    case .double: return "Double"
    case .float32: return "Float32"
    case .int32: return "Int32"
    default:
        if #available(macOS 12.0, *), type == .float16 {
            return "Float16"
        }
        if #available(macOS 26.0, *), type == .int8 {
            return "Int8"
        }
        return "Unknown (\(type.rawValue))"
    }
}

func pixelFormatName(_ format: OSType) -> String {
    switch format {
    case kCVPixelFormatType_32BGRA: return "32BGRA"
    case kCVPixelFormatType_32ARGB: return "32ARGB"
    case kCVPixelFormatType_OneComponent8: return "OneComponent8"
    case kCVPixelFormatType_OneComponent16Half: return "OneComponent16Half"
    case kCVPixelFormatType_OneComponent32Float: return "OneComponent32Float"
    default:
        let bytes = [24, 16, 8, 0].map { UInt8((format >> $0) & 0xFF) }
        return String(bytes: bytes, encoding: .ascii) ?? "\(format)"
    }
}

func range(_ value: NSRange) -> [String: Any] {
    // NSRange of an unbounded dimension has length NSNotFound or a huge value; -1 matches the specification's "no upper bound".
    let upper = value.length == NSNotFound || value.length > Int(Int32.max) ? -1 : value.location + value.length
    return ["lower": value.location, "upper": upper]
}

func featureType(_ feature: MLFeatureDescription) -> [String: Any] {
    var out: [String: Any] = [:]
    if feature.isOptional {
        out["optional"] = true
    }
    switch feature.type {
    case .int64: out["kind"] = "int64"
    case .double: out["kind"] = "double"
    case .string: out["kind"] = "string"
    case .image:
        out["kind"] = "image"
        if let image = feature.imageConstraint {
            out["width"] = image.pixelsWide
            out["height"] = image.pixelsHigh
            out["pixelFormat"] = pixelFormatName(image.pixelFormatType)
            out["colorSpace"] = image.pixelFormatType == kCVPixelFormatType_OneComponent8 ? "Grayscale" : image.pixelFormatType == kCVPixelFormatType_OneComponent16Half ? "Grayscale Float16" : "RGB"
            let size = image.sizeConstraint
            switch size.type {
            case .enumerated:
                // A fixed size comes back as an enumeration of itself.
                let sizes = size.enumeratedImageSizes
                if sizes.count > 1 || sizes.first.map({ $0.pixelsWide != image.pixelsWide || $0.pixelsHigh != image.pixelsHigh }) == true {
                    out["enumeratedSizes"] = sizes.map { ["width": $0.pixelsWide, "height": $0.pixelsHigh] }
                }
            case .range:
                out["sizeRange"] = ["width": range(size.pixelsWideRange), "height": range(size.pixelsHighRange)]
            default: break
            }
        }
    case .multiArray:
        out["kind"] = "multiArray"
        if let array = feature.multiArrayConstraint {
            out["shape"] = array.shape.map { $0.intValue }
            out["dataType"] = arrayDataType(array.dataType)
            let shape = array.shapeConstraint
            switch shape.type {
            case .enumerated:
                // A fixed shape comes back as an enumeration of itself.
                let shapes = shape.enumeratedShapes.map { $0.map { $0.intValue } }
                if shapes.count > 1 || shapes.first.map({ $0 != array.shape.map { $0.intValue } }) == true {
                    out["enumeratedShapes"] = shapes
                }
            case .range:
                out["shapeRange"] = shape.sizeRangeForDimension.map { range($0.rangeValue) }
            default: break
            }
        }
    case .dictionary:
        out["kind"] = "dictionary"
        out["keyType"] = feature.dictionaryConstraint?.keyType == .string ? "string" : "int64"
    case .sequence:
        out["kind"] = "sequence"
        if let sequence = feature.sequenceConstraint {
            out["elementType"] = sequence.valueDescription.type == .string ? "string" : "int64"
            out["sizeRange"] = range(sequence.countRange)
        }
    default:
        if #available(macOS 15.0, *), feature.type == .state {
            out["kind"] = "state"
            if let state = feature.stateConstraint {
                out["shape"] = state.bufferShape
                out["dataType"] = arrayDataType(state.dataType)
            }
        } else {
            out["kind"] = "unknown"
        }
    }
    return out
}

func features(_ map: [String: MLFeatureDescription]) -> [[String: Any]] {
    map.keys.sorted().map { name in
        ["name": name, "type": featureType(map[name]!)]
    }
}

func describe(_ description: MLModelDescription) -> [String: Any] {
    var metadata: [String: Any] = [:]
    let raw = description.metadata
    if let value = raw[.description] as? String, !value.isEmpty { metadata["shortDescription"] = value }
    if let value = raw[.versionString] as? String, !value.isEmpty { metadata["version"] = value }
    if let value = raw[.author] as? String, !value.isEmpty { metadata["author"] = value }
    if let value = raw[.license] as? String, !value.isEmpty { metadata["license"] = value }
    let creator = raw[.creatorDefinedKey] as? [String: String] ?? [:]
    metadata["userDefined"] = creator.keys.sorted().map { ["key": $0, "value": creator[$0]!] }
    var out: [String: Any] = [
        "inputs": features(description.inputDescriptionsByName),
        "outputs": features(description.outputDescriptionsByName),
        "trainingInputs": features(description.trainingInputDescriptionsByName),
        "metadata": metadata,
        "isUpdatable": description.isUpdatable,
    ]
    if #available(macOS 15.0, *) {
        out["states"] = features(description.stateDescriptionsByName)
    } else {
        out["states"] = []
    }
    if let name = description.predictedFeatureName { out["predictedFeatureName"] = name }
    if let name = description.predictedProbabilitiesName { out["predictedProbabilitiesName"] = name }
    if let labels = description.classLabels {
        out["classLabels"] = ["count": labels.count, "sample": labels.prefix(20).map { "\($0)" }]
    }
    return out
}
