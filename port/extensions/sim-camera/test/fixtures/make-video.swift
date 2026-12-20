// A synthetic test video: each second one solid color, a white band over the left half of the top tenth (so a reader
// can tell which way is up and whether the picture is mirrored) and the frame number in the middle.
// Usage: make-video.swift <out.mp4> <width> <height> <fps> <colors>, colors a comma list of red, green, blue, gray,
// yellow, magenta: one second each.
import AVFoundation
import CoreText
import Foundation

let args = CommandLine.arguments
guard args.count == 6, let width = Int(args[2]), let height = Int(args[3]), let fps = Int32(args[4]) else {
	FileHandle.standardError.write("usage: make-video.swift <out.mp4> <width> <height> <fps> <colors>\n".data(using: .utf8)!)
	exit(2)
}
let palette: [String: (CGFloat, CGFloat, CGFloat)] = ["red": (1, 0, 0), "green": (0, 1, 0), "blue": (0, 0, 1), "gray": (0.5, 0.5, 0.5), "yellow": (1, 1, 0), "magenta": (1, 0, 1)]
let colors = args[5].split(separator: ",").map { palette[String($0)]! }
let url = URL(fileURLWithPath: args[1])
try? FileManager.default.removeItem(at: url)
let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)
let font = CTFontCreateWithName("Menlo-Bold" as CFString, CGFloat(height) / 12, nil)
for frame in 0..<(colors.count * Int(fps)) {
	while !input.isReadyForMoreMediaData { usleep(1000) }
	var buffer: CVPixelBuffer?
	CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
	CVPixelBufferLockBaseAddress(buffer!, [])
	let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer!), width: width, height: height, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer!), space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
	let (r, g, b) = colors[frame / Int(fps)]
	context.setFillColor(red: r, green: g, blue: b, alpha: 1)
	context.fill(CGRect(x: 0, y: 0, width: width, height: height))
	context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
	// CoreGraphics' origin is the bottom left: the band at the top of the picture is at the end of y.
	context.fill(CGRect(x: 0, y: height - height / 10, width: width / 2, height: height / 10))
	let text = NSAttributedString(string: String(frame), attributes: [kCTFontAttributeName as NSAttributedString.Key: font, kCTForegroundColorAttributeName as NSAttributedString.Key: CGColor(gray: 0, alpha: 1)])
	let line = CTLineCreateWithAttributedString(text)
	context.textPosition = CGPoint(x: CGFloat(width) / 2 - CTLineGetImageBounds(line, context).width / 2, y: CGFloat(height) / 2)
	CTLineDraw(line, context)
	CVPixelBufferUnlockBaseAddress(buffer!, [])
	adaptor.append(buffer!, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: fps))
}
input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
if writer.status != .completed {
	FileHandle.standardError.write("writing failed: \(String(describing: writer.error))\n".data(using: .utf8)!)
	exit(1)
}
