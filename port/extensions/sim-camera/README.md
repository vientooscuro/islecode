# Simulator Camera

The iOS Simulator has no camera. Simulator Camera gives it one that plays a video file, so a camera app can be run and debugged on the simulator with frames from a recording (a face turning its head, a document, a scene). The app is not changed: no code, project, scheme, Info.plist or build setting, and no framework linked into it. A library built on this Mac is injected at launch on the simulator only.

## Use

1. Set `rscode.simCamera.video` to a `.mov`, `.mp4` or `.m4v` file (an absolute path, `~/...`, or a path relative to the workspace folder), or run **Xcode: Choose Simulator Camera Video...**.
2. Choose the scheme and an iOS simulator as for Run, then run **Xcode: Run with Simulator Camera** or **Xcode: Debug with Simulator Camera**.
3. While the app runs, the status bar shows the video. Click it for the controls: choose another video, pause and resume, play from the start, loop, mirror, stop the app. A change to a `rscode.simCamera.*` setting reaches the running app too.

The app's output (stdout and stderr, with the library's `[SimulatorCamera]` lines) goes to the Simulator Camera output channel for Run, and to the Debug Console for Debug.

| Setting | Default | What it does |
|---|---|---|
| `rscode.simCamera.video` | (none) | The video the camera plays. |
| `rscode.simCamera.loop` | `true` | Play again from the start at the end; off, the last frame stays. |
| `rscode.simCamera.fps` | `0` | Frames per second delivered. `0` follows the app's `activeVideoMinFrameDuration`, else the video's own rate. |
| `rscode.simCamera.mirror` | `false` | Flip the video horizontally first, for a recording that is already mirrored. |
| `rscode.simCamera.rotation` | `0` | Turn the video clockwise first (0, 90, 180, 270), for a recording with wrong orientation metadata. |

## How it works

`kit/` is an Objective-C library. The first run builds it with the selected Xcode (`xcrun --sdk iphonesimulator clang`, arm64 and x86_64, iOS Simulator 15.0 or later) into the extension's global storage, signs it ad hoc and keeps it under a key made of the Xcode build, the SDK version and the sources (`lib/kit-build.js`). It does not compile for a device (`#error` unless `TARGET_OS_SIMULATOR`), and the extension refuses any destination other than an iOS simulator and any build product not built for one (`lib/launch.js`), so the library never reaches a device, an archive or a build folder.

Run builds the scheme through the Xcode extension's runner, installs the app with its `installSimulatorApp`, and launches it with `simctl launch --console`, passing `DYLD_INSERT_LIBRARIES` and the `RS_SIMCAM_*` variables through `SIMCTL_CHILD_` (simctl hands only those to the app). Debug starts the Xcode extension's own debug configuration (`rscode-xcode`); see the limits below for how the variables reach it.

The library replaces AVFoundation's capture classes' methods in the app's process (method swizzling) when `RS_SIMCAM_VIDEO` or `RS_SIMCAM_CONTROL` is set; otherwise it does nothing. A video is decoded with `AVAssetReader` on its own queue, a few frames ahead of playback. A timer at the delivered rate takes the frame due now, turns it as each connection asks, and renders it with Core Image into the pixel format each output asked for.

While the app runs, the extension writes the control file (`lib/control.js`), a JSON object with `video`, `loop`, `fps`, `mirror`, `rotation`, `paused` and `restart`, in a private temporary folder; the library polls it every 250 ms. A video switched there plays from its start.

## What the camera fakes

- Discovery: `AVCaptureDevice.default(for: .video)`, `default(.builtInWideAngleCamera, for:position:)`, `DiscoverySession(...).devices`, `devices(for:)`, `AVCaptureDevice(uniqueID:)`, `systemPreferredCamera`. There is a back and a front wide-angle camera; any other device type (dual, triple, TrueDepth, ultra wide, LiDAR) is not there, as on a phone without it.
- Access: `authorizationStatus(for: .video)` is `.authorized` and `requestAccess(for: .video)` answers `true` without a prompt. Audio access stays the simulator's own.
- The device: position, unique ID, name, formats (the video's own size in landscape, plus 640x480, 1280x720 and 1920x1080, each 1 to 60 fps, `420v`), `activeFormat`, `activeVideoMinFrameDuration` and `activeVideoMaxFrameDuration`, `lockForConfiguration`, and focus, exposure, white balance, zoom, HDR and color space values that are kept and read back without effect. Torch and flash are absent.
- The session: `AVCaptureDeviceInput(device:)`, `canAddInput`, `addInput`, `canAddOutput`, `addOutput`, `inputs`, `outputs`, `connections`, `sessionPreset` (a fixed-size preset sets the frame size, cropped to fill), `startRunning`, `stopRunning`, `isRunning` (with key-value observing and the did-start and did-stop notifications).
- `AVCaptureVideoDataOutput`: the sample buffer delegate and its queue, `videoSettings` with `kCVPixelFormatType_32BGRA`, `420YpCbCr8BiPlanarVideoRange` or `FullRange` (another format raises, as on a phone), `alwaysDiscardsLateVideoFrames` (a frame that comes while the delegate is busy goes to `didDrop`), and sample buffers stamped with the host clock at the delivered rate.
- `AVCaptureConnection`: `videoRotationAngle` and `videoOrientation`, `isVideoMirrored` and `automaticallyAdjustsVideoMirroring`, `isEnabled`. As on a phone, a data output connection at angle 0 (the default) delivers landscape buffers with the picture turned a quarter counterclockwise, and angle 90 delivers it upright. The preview connection is upright and mirrored for the front camera.
- `AVCaptureVideoPreviewLayer` (`init(session:)`, `session`, `connection`, `videoGravity`): a sublayer named `RSSimulatorCamera` shows the frames, at most 1280 pixels on the longer side.
- `AVCapturePhotoOutput.capturePhoto(with:delegate:)`: the current frame as a JPEG (`fileDataRepresentation`, `cgImageRepresentation`) or a pixel buffer when the settings ask for a pixel format, through the delegate's will-begin, will-capture, did-capture, did-finish-processing and did-finish-capture callbacks. Its pixels are turned as the photo connection asks and its orientation tag is always up.
- `AVCaptureMetadataOutput` can be added and its object types set, but it reports no objects.

## Not supported

- `AVCaptureMovieFileOutput` and `AVCaptureDepthDataOutput`: `canAddOutput` returns `false`, as for an output the device cannot feed.
- Audio: an audio input or `AVCaptureAudioDataOutput` is accepted and stays silent.
- HEIF, RAW, Live Photos, depth, portrait matte, flash and bracketed photos; a photo is always a JPEG.
- `AVCaptureMultiCamSession` with two cameras at once, `AVCaptureDataOutputSynchronizer`, metadata detection (faces, codes), camera intrinsics, `UIImagePickerController` with the camera source (the simulator reports the camera source unavailable).
- A method of a capture class not named above reaches AVFoundation, whose objects have no camera on the simulator: it may return nothing or zero.

## Limits

- Debug with Simulator Camera: the Xcode extension has no hook for another extension's launch environment, and its simulator launch inherits the extension host's environment. The variables are put into the extension host's `process.env` for as long as one Debug takes to start (its build included) and restored right after (`lib/debug-env.js`). A simulator Run started in that window by another command would get the camera too. The Main Thread Checker, or a `DYLD_INSERT_LIBRARIES` of the scheme diagnostics, replaces the library, so Debug refuses to start with either. A hook in `rscode.xcode` (a launch environment passed to its Debug and Run) would remove the window.
- Run's output does not reach App Log, which reads only the Xcode extension's own launches.
- The library is built for iOS Simulator 15.0 or later and was tried on iOS 27.2 with a Debug build. A Release build for the simulator is launched the same way but was not tried.

## Design notes

Other ways to give the simulator a camera, read before writing this one:

- RocketSim's Simulator Camera Support streams the Mac's camera into the simulator; the app links RocketSim Connect, a framework bundled with RocketSim, and the documentation lists the Mac camera's resolution and missing audio as limits. Linking a framework is an app change, which this extension does not make.
- [Holo](https://github.com/noppefoxwolf/holo) plays a video in the simulator through replacement types (`AnyCaptureDevice`, `AnyCaptureSessionContainer`) that the app aliases under `#if targetEnvironment(simulator)`. [iCimulator](https://github.com/YuigaWada/iCimulator) and [SimulatorCamera](https://github.com/Akylas/SimulatorCamera) also use their own session types fed from a Mac-side server, and CamBridge offers a drop-in `CamBridgeCaptureSession`. All change the app's code.
- So the library keeps AVFoundation's API and types: it swizzles the capture classes' methods and makes the cameras, formats, inputs, connections, photos and resolved photo settings as subclasses of AVFoundation's own classes, allocated without their framework initializer, so that `is AVCaptureDevice` and `as AVCapturePhoto` hold in the app. AVFoundation calls some of the replaced methods itself (a new `AVCapturePhotoOutput` reads the default camera's format); such a call, recognized by its return address in an AVFoundation image, gets AVFoundation's own answer, since a fake object lacks the private state it reads next.
- Decoding runs ahead of playback on its own queue because `copyNextSampleBuffer` took up to 0.7 s for one small frame on a fresh simulator on a loaded Mac; with read-ahead, the camera repeats a frame and keeps its rate instead.
- Frames are rendered with Core Image without color management, so the app gets the video's values as decoded; Core Image's kernels are compiled once before the first session starts, since the first render took 0.6 s on a fresh simulator.

## Tests

`bun test port/extensions/sim-camera` runs the build plan and cache key, the launch arguments and environment, the settings, the refusal of devices, the control file, the Debug environment window and the activation against a mocked `vscode` and Xcode API.

The proof runs the library for real: `RSCODE_SIM_CAMERA_PROOF=1 bun test port/extensions/sim-camera/test/proof.test.ts`. It builds the library, makes two synthetic videos with `test/fixtures/make-video.swift`, creates its own simulator, builds `test/fixtures/SimCameraFixture` (a camera app that knows nothing of the library and prints what it receives) and checks the frame rate, size, pixel format, orientation, mirroring, photo, preview and a live video switch. It removes the simulator and its files at the end. It needs Xcode and checks for 6 GB of free disk first.
