import Foundation
import Metal

/// Writes a parameter's value into the bytes of a buffer argument by the pipeline's reflection, not by a layout of
/// our own: offsets, strides and padding come from the compiler (MetalPetal's MTIFunctionArgumentsEncoder does the
/// same for scalars; here structs, arrays and matrices too). A member the value does not name stays zero.
enum Pack {
    enum Base { case f32, f16, i32, u32, i16, u16, i8, u8, b8, i64, u64 }

    /// The base type, the components per column and the columns of a scalar, vector or matrix data type.
    static func shape(_ type: MTLDataType) -> (Base, Int, Int)? {
        switch type {
        case .float: return (.f32, 1, 1)
        case .float2: return (.f32, 2, 1)
        case .float3: return (.f32, 3, 1)
        case .float4: return (.f32, 4, 1)
        case .float2x2: return (.f32, 2, 2)
        case .float2x3: return (.f32, 3, 2)
        case .float2x4: return (.f32, 4, 2)
        case .float3x2: return (.f32, 2, 3)
        case .float3x3: return (.f32, 3, 3)
        case .float3x4: return (.f32, 4, 3)
        case .float4x2: return (.f32, 2, 4)
        case .float4x3: return (.f32, 3, 4)
        case .float4x4: return (.f32, 4, 4)
        case .half: return (.f16, 1, 1)
        case .half2: return (.f16, 2, 1)
        case .half3: return (.f16, 3, 1)
        case .half4: return (.f16, 4, 1)
        case .half2x2: return (.f16, 2, 2)
        case .half2x3: return (.f16, 3, 2)
        case .half2x4: return (.f16, 4, 2)
        case .half3x2: return (.f16, 2, 3)
        case .half3x3: return (.f16, 3, 3)
        case .half3x4: return (.f16, 4, 3)
        case .half4x2: return (.f16, 2, 4)
        case .half4x3: return (.f16, 3, 4)
        case .half4x4: return (.f16, 4, 4)
        case .int: return (.i32, 1, 1)
        case .int2: return (.i32, 2, 1)
        case .int3: return (.i32, 3, 1)
        case .int4: return (.i32, 4, 1)
        case .uint: return (.u32, 1, 1)
        case .uint2: return (.u32, 2, 1)
        case .uint3: return (.u32, 3, 1)
        case .uint4: return (.u32, 4, 1)
        case .short: return (.i16, 1, 1)
        case .short2: return (.i16, 2, 1)
        case .short3: return (.i16, 3, 1)
        case .short4: return (.i16, 4, 1)
        case .ushort: return (.u16, 1, 1)
        case .ushort2: return (.u16, 2, 1)
        case .ushort3: return (.u16, 3, 1)
        case .ushort4: return (.u16, 4, 1)
        case .char: return (.i8, 1, 1)
        case .char2: return (.i8, 2, 1)
        case .char3: return (.i8, 3, 1)
        case .char4: return (.i8, 4, 1)
        case .uchar: return (.u8, 1, 1)
        case .uchar2: return (.u8, 2, 1)
        case .uchar3: return (.u8, 3, 1)
        case .uchar4: return (.u8, 4, 1)
        case .bool: return (.b8, 1, 1)
        case .bool2: return (.b8, 2, 1)
        case .bool3: return (.b8, 3, 1)
        case .bool4: return (.b8, 4, 1)
        case .long: return (.i64, 1, 1)
        case .ulong: return (.u64, 1, 1)
        default: return nil
        }
    }

    static func size(_ base: Base) -> Int {
        switch base {
        case .f32, .i32, .u32: return 4
        case .f16, .i16, .u16: return 2
        case .i8, .u8, .b8: return 1
        case .i64, .u64: return 8
        }
    }

    /// The bytes between two columns of a matrix, or of a vector's own size: a 3-component column takes 4.
    static func columnStride(_ base: Base, rows: Int) -> Int {
        size(base) * (rows == 3 ? 4 : rows)
    }

    static func write(_ value: Any?, type: MTLDataType, structType: MTLStructType?, arrayType: MTLArrayType?, into bytes: UnsafeMutableRawBufferPointer, at offset: Int) {
        switch type {
        case .struct:
            guard let structType, let fields = value as? [String: Any] else { return }
            for member in structType.members {
                write(fields[member.name], type: member.dataType, structType: member.structType(), arrayType: member.arrayType(), into: bytes, at: offset + member.offset)
            }
        case .array:
            guard let arrayType, let items = value as? [Any] else { return }
            for index in 0..<min(items.count, arrayType.arrayLength) {
                write(items[index], type: arrayType.elementType, structType: arrayType.elementStructType(), arrayType: arrayType.element(), into: bytes, at: offset + index * arrayType.stride)
            }
        default:
            guard let (base, rows, columns) = shape(type) else { return }
            let values = components(value)
            let stride = columnStride(base, rows: rows)
            for column in 0..<columns {
                for row in 0..<rows {
                    let index = column * rows + row
                    guard index < values.count else { continue }
                    let at = offset + column * stride + row * size(base)
                    guard at + size(base) <= bytes.count else { return }
                    store(values[index], base: base, into: bytes, at: at)
                }
            }
        }
    }

    static func store(_ value: Double, base: Base, into bytes: UnsafeMutableRawBufferPointer, at offset: Int) {
        func clamp<T: FixedWidthInteger>(_: T.Type) -> T {
            guard value.isFinite else { return 0 }
            return T(max(Double(T.min), min(Double(T.max), value.rounded())))
        }
        switch base {
        case .f32: bytes.storeBytes(of: Float(value), toByteOffset: offset, as: Float.self)
        case .f16: bytes.storeBytes(of: Images.halfBits(Float(value)), toByteOffset: offset, as: UInt16.self)
        case .i32: bytes.storeBytes(of: clamp(Int32.self), toByteOffset: offset, as: Int32.self)
        case .u32: bytes.storeBytes(of: clamp(UInt32.self), toByteOffset: offset, as: UInt32.self)
        case .i16: bytes.storeBytes(of: clamp(Int16.self), toByteOffset: offset, as: Int16.self)
        case .u16: bytes.storeBytes(of: clamp(UInt16.self), toByteOffset: offset, as: UInt16.self)
        case .i8: bytes.storeBytes(of: clamp(Int8.self), toByteOffset: offset, as: Int8.self)
        case .u8: bytes.storeBytes(of: clamp(UInt8.self), toByteOffset: offset, as: UInt8.self)
        case .b8: bytes.storeBytes(of: UInt8(value != 0 ? 1 : 0), toByteOffset: offset, as: UInt8.self)
        case .i64: bytes.storeBytes(of: clamp(Int64.self), toByteOffset: offset, as: Int64.self)
        case .u64: bytes.storeBytes(of: clamp(UInt64.self), toByteOffset: offset, as: UInt64.self)
        }
    }

    /// The bytes of one buffer argument.
    static func bytes(for binding: MTLBufferBinding, value: Any?) -> [UInt8] {
        var out = [UInt8](repeating: 0, count: max(binding.bufferDataSize, 1))
        out.withUnsafeMutableBytes { buffer in
            write(value, type: binding.bufferDataType, structType: binding.bufferStructType, arrayType: nil, into: buffer, at: 0)
        }
        return out
    }
}
