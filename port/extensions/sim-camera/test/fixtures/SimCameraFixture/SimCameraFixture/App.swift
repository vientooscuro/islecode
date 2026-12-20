// A camera app as plain as they come, to prove the simulator camera: it finds a camera, opens an AVCaptureSession with
// a video data output and a preview layer, and prints what it receives once a second. FIXTURE_* environment variables
// choose the camera, the pixel format, the orientation and how long it runs; then it takes a photo and exits.
import AVFoundation
import SwiftUI
import UIKit

private let environment = ProcessInfo.processInfo.environment
private func say(_ text: String) {
	print("FIXTURE \(text)")
	fflush(stdout)
}

// SwiftUI owns the scene, which UIKit requires of an app.
@main
struct FixtureApp: App {
	var body: some Scene {
		WindowGroup { CameraView().ignoresSafeArea() }
	}
}

struct CameraView: UIViewControllerRepresentable {
	func makeUIViewController(context: Context) -> CameraViewController { CameraViewController() }
	func updateUIViewController(_ controller: CameraViewController, context: Context) {}
}

final class CameraViewController: UIViewController, AVCaptureVideoDataOutputSampleBufferDelegate, AVCapturePhotoCaptureDelegate {
	private let session = AVCaptureSession()
	private let output = AVCaptureVideoDataOutput()
	private let photoOutput = AVCapturePhotoOutput()
	private let sessionQueue = DispatchQueue(label: "fixture.session")
	private let frameQueue = DispatchQueue(label: "fixture.frames")
	private var preview: AVCaptureVideoPreviewLayer!
	private var start: CFTimeInterval = 0
	private var second = 0
	private var frames = 0
	private var total = 0
	private var lastPTS: CMTime?
	private var ptsDeltas: [Double] = []
	private var sample = ""

	override func viewDidLoad() {
		super.viewDidLoad()
		view.backgroundColor = .black
		preview = AVCaptureVideoPreviewLayer(session: session)
		preview.videoGravity = .resizeAspectFill
		preview.frame = view.bounds
		view.layer.addSublayer(preview)
		sessionQueue.async { self.configure() }
	}

	private func configure() {
		let position: AVCaptureDevice.Position = environment["FIXTURE_POSITION"] == "front" ? .front : .back
		let discovery = AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInTripleCamera, .builtInDualWideCamera, .builtInWideAngleCamera], mediaType: .video, position: .unspecified)
		say("authorization=\(AVCaptureDevice.authorizationStatus(for: .video).rawValue) discovery=\(discovery.devices.map(\.localizedName).joined(separator: ","))")
		guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position) else {
			say("error=no-camera")
			exit(1)
		}
		let format = device.activeFormat
		let dimensions = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
		say("device=\(device.localizedName) position=\(device.position.rawValue) formats=\(device.formats.count) active=\(dimensions.width)x\(dimensions.height) fpsRange=\(format.videoSupportedFrameRateRanges.first.map { "\($0.minFrameRate)-\($0.maxFrameRate)" } ?? "none")")
		do {
			try device.lockForConfiguration()
			if device.isFocusModeSupported(.continuousAutoFocus) { device.focusMode = .continuousAutoFocus }
			device.unlockForConfiguration()
			let input = try AVCaptureDeviceInput(device: device)
			session.beginConfiguration()
			guard session.canAddInput(input) else {
				say("error=cannot-add-input")
				exit(1)
			}
			session.addInput(input)
			let pixelFormat: OSType = switch environment["FIXTURE_FORMAT"] {
			case "420v": kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
			case "420f": kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
			default: kCVPixelFormatType_32BGRA
			}
			output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: pixelFormat]
			output.alwaysDiscardsLateVideoFrames = true
			output.setSampleBufferDelegate(self, queue: frameQueue)
			guard session.canAddOutput(output), session.canAddOutput(photoOutput) else {
				say("error=cannot-add-output")
				exit(1)
			}
			session.addOutput(output)
			session.addOutput(photoOutput)
			say("movieOutputAllowed=\(session.canAddOutput(AVCaptureMovieFileOutput()))")
			if let connection = output.connection(with: .video) {
				switch environment["FIXTURE_ORIENTATION"] ?? "portrait" {
				case "portrait": connection.videoRotationAngle = 90
				case "landscapeRight": connection.videoRotationAngle = 0
				default: break
				}
				if environment["FIXTURE_MIRROR"] == "1" {
					connection.automaticallyAdjustsVideoMirroring = false
					connection.isVideoMirrored = true
				}
				photoOutput.connection(with: .video)?.videoRotationAngle = connection.videoRotationAngle
				say("connection angle=\(Int(connection.videoRotationAngle)) mirrored=\(connection.isVideoMirrored)")
			} else {
				say("error=no-connection")
			}
			session.commitConfiguration()
		} catch {
			say("error=\(error)")
			exit(1)
		}
		start = CACurrentMediaTime()
		session.startRunning()
		say("running=\(session.isRunning)")
		let seconds = Double(environment["FIXTURE_SECONDS"] ?? "6") ?? 6
		sessionQueue.asyncAfter(deadline: .now() + seconds) { self.finish() }
	}

	func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
		let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
		if let last = lastPTS { ptsDeltas.append((pts - last).seconds * 1000) }
		lastPTS = pts
		frames += 1
		total += 1
		if frames == 15 { sample = describe(CMSampleBufferGetImageBuffer(sampleBuffer)!) }
		let elapsed = Int(CACurrentMediaTime() - start)
		if elapsed > second {
			let delta = ptsDeltas.isEmpty ? 0 : ptsDeltas.reduce(0, +) / Double(ptsDeltas.count)
			say("second=\(elapsed) frames=\(frames) \(sample) ptsDeltaMs=\(String(format: "%.1f", delta))")
			second = elapsed
			frames = 0
			ptsDeltas.removeAll()
		}
	}

	func captureOutput(_ output: AVCaptureOutput, didDrop sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
		say("dropped")
	}

	/// The size, pixel format, mean color (or luma) and the brightest edge: the video's white band marks its top.
	private func describe(_ buffer: CVPixelBuffer) -> String {
		CVPixelBufferLockBaseAddress(buffer, .readOnly)
		defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
		let format = CVPixelBufferGetPixelFormatType(buffer)
		let planar = CVPixelBufferIsPlanar(buffer)
		let width = planar ? CVPixelBufferGetWidthOfPlane(buffer, 0) : CVPixelBufferGetWidth(buffer)
		let height = planar ? CVPixelBufferGetHeightOfPlane(buffer, 0) : CVPixelBufferGetHeight(buffer)
		let base = (planar ? CVPixelBufferGetBaseAddressOfPlane(buffer, 0) : CVPixelBufferGetBaseAddress(buffer))!.assumingMemoryBound(to: UInt8.self)
		let row = planar ? CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) : CVPixelBufferGetBytesPerRow(buffer)
		func pixel(_ x: Int, _ y: Int) -> (Double, Double, Double, Double) {
			if planar {
				let luma = Double(base[y * row + x])
				return (luma, luma, luma, luma)
			}
			let p = base + y * row + x * 4
			let (b, g, r) = (Double(p[0]), Double(p[1]), Double(p[2]))
			return (r, g, b, 0.299 * r + 0.587 * g + 0.114 * b)
		}
		func mean(_ xs: StrideTo<Int>, _ ys: StrideTo<Int>) -> (Double, Double, Double, Double) {
			var sum = (0.0, 0.0, 0.0, 0.0), count = 0.0
			for y in ys { for x in xs { let p = pixel(x, y); sum = (sum.0 + p.0, sum.1 + p.1, sum.2 + p.2, sum.3 + p.3); count += 1 } }
			return (sum.0 / count, sum.1 / count, sum.2 / count, sum.3 / count)
		}
		let band = max(1, min(width, height) / 20)
		let middle = mean(stride(from: width / 4, to: width * 3 / 4, by: 4), stride(from: height / 4, to: height * 3 / 4, by: 4))
		// Each edge as its two halves, in reading order (left to right, top to bottom).
		let edges: [(String, Double, Double)] = [
			("top", mean(stride(from: 0, to: width / 2, by: 2), stride(from: 0, to: band, by: 1)).3, mean(stride(from: width / 2, to: width, by: 2), stride(from: 0, to: band, by: 1)).3),
			("bottom", mean(stride(from: 0, to: width / 2, by: 2), stride(from: height - band, to: height, by: 1)).3, mean(stride(from: width / 2, to: width, by: 2), stride(from: height - band, to: height, by: 1)).3),
			("left", mean(stride(from: 0, to: band, by: 1), stride(from: 0, to: height / 2, by: 2)).3, mean(stride(from: 0, to: band, by: 1), stride(from: height / 2, to: height, by: 2)).3),
			("right", mean(stride(from: width - band, to: width, by: 1), stride(from: 0, to: height / 2, by: 2)).3, mean(stride(from: width - band, to: width, by: 1), stride(from: height / 2, to: height, by: 2)).3),
		]
		let brightest = edges.max { max($0.1, $0.2) < max($1.1, $1.2) }!
		let bright = "\(brightest.0)-\(brightest.1 > brightest.2 ? "start" : "end")"
		let fourCC = String(bytes: [24, 16, 8, 0].map { UInt8((format >> $0) & 0xFF) }, encoding: .ascii) ?? "?"
		let color = planar ? "luma=\(Int(middle.3))" : "rgb=\(Int(middle.0)),\(Int(middle.1)),\(Int(middle.2))"
		return "size=\(width)x\(height) format=\(fourCC) \(color) bright=\(bright)"
	}

	private func finish() {
		let settings = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
		photoOutput.capturePhoto(with: settings, delegate: self)
	}

	func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
		let data = photo.fileDataRepresentation()
		let image = data.flatMap { UIImage(data: $0) }
		say("photo bytes=\(data?.count ?? 0) size=\(Int(image?.size.width ?? 0))x\(Int(image?.size.height ?? 0)) settings=\(photo.resolvedSettings.photoDimensions.width)x\(photo.resolvedSettings.photoDimensions.height)")
	}

	func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
		DispatchQueue.main.async {
			let layer = self.preview.sublayers?.first { $0.name == "RSSimulatorCamera" }
			let size = (layer?.contents).map { CGSize(width: ($0 as! CGImage).width, height: ($0 as! CGImage).height) } ?? .zero
			say("preview frames=\(layer != nil) image=\(Int(size.width))x\(Int(size.height)) previewMirrored=\(self.preview.connection?.isVideoMirrored ?? false)")
			self.sessionQueue.async {
				self.session.stopRunning()
				let elapsed = CACurrentMediaTime() - self.start
				say("done frames=\(self.total) seconds=\(String(format: "%.2f", elapsed)) fps=\(String(format: "%.2f", Double(self.total) / elapsed)) running=\(self.session.isRunning)")
				exit(0)
			}
		}
	}
}
