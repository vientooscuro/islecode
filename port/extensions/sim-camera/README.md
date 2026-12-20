# Simulator Camera

The iOS Simulator has no camera. Simulator Camera gives it one that plays a video file, so a camera app can be run and debugged on the simulator with frames from a recording (a face turning its head, a document, a scene). The app is not changed: no code, project, scheme, Info.plist or build setting, and no framework linked into it. A library built on this Mac is injected at launch on the simulator only.

## Use

1. Set `rscode.simCamera.video` to a `.mov`, `.mp4` or `.m4v` file (an absolute path, `~/...`, or a path relative to the workspace folder), or run **Xcode: Choose Simulator Camera Video...**.
2. Choose the scheme and an iOS simulator as for Run, then run **Xcode: Run with Simulator Camera** or **Xcode: Debug with Simulator Camera**.
3. While the app runs, the status bar shows the video. Click it for the controls: choose another video, pause and resume, play from the start, loop, mirror, stop the app. A change to a `rscode.simCamera.*` setting reaches the running app too.

The app's output (stdout and stderr, with the library's `[SimulatorCamera]` lines) goes where the Xcode extension sends it: the Xcode output for Run, the Debug Console for Debug, and in both cases to the extensions that observe app output (App Log, Frame Budget). Xcode: Stop ends a Run with the camera as it ends a Run.

| Setting | Default | What it does |
|---|---|---|
| `rscode.simCamera.video` | (none) | The video the camera plays. |
| `rscode.simCamera.loop` | `true` | Play again from the start at the end; off, the last frame stays. |
| `rscode.simCamera.fps` | `0` | Frames per second delivered. `0` follows the app's `activeVideoMinFrameDuration`, else the video's own rate. |
| `rscode.simCamera.mirror` | `false` | Flip the video horizontally first, for a recording that is already mirrored. |
| `rscode.simCamera.rotation` | `0` | Turn the video clockwise first (0, 90, 180, 270), for a recording with wrong orientation metadata. |

## How it works

`kit/` is an Objective-C library. The first run builds it with the selected Xcode (`xcrun --sdk iphonesimulator clang`, arm64 and x86_64, iOS Simulator 15.0 or later) into the extension's global storage, signs it ad hoc and keeps it under a key made of the Xcode build, the SDK version and the sources (`lib/kit-build.js`). It does not compile for a device (`#error` unless `TARGET_OS_SIMULATOR`), and the extension refuses any destination other than an iOS simulator and any build product not built for one (`lib/launch.js`), so the library never reaches a device, an archive or a build folder.

Run hands `DYLD_INSERT_LIBRARIES` and the `RS_SIMCAM_*` variables to the Xcode extension's `launchSimulatorApp` (`port/extensions/xcode/api.js`), which builds, installs and launches the scheme through its own Run console (`simctl launch --console`) and passes the variables to the app with simctl's `SIMCTL_CHILD_` prefix. Debug starts the Xcode extension's debug configuration (`rscode-xcode`) with the same variables as its `launchEnvironment`. The Xcode extension accepts them for an iOS simulator only, and refuses them when the scheme diagnostics insert a library too (the Main Thread Checker, or `DYLD_INSERT_LIBRARIES` in `rscode.xcode.diagnostics.environment`).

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

- The camera cannot run with the Main Thread Checker or another inserted library: only one `DYLD_INSERT_LIBRARIES` reaches the app, and the Xcode extension says so instead of launching.
- The library is built for iOS Simulator 15.0 or later and was tried on iOS 27.2 with a Debug build. A Release build for the simulator is launched the same way but was not tried.

## Design notes

Other ways to give the simulator a camera, read before writing this one:

- RocketSim's Simulator Camera Support streams the Mac's camera into the simulator; the app links RocketSim Connect, a framework bundled with RocketSim, and the documentation lists the Mac camera's resolution and missing audio as limits. Linking a framework is an app change, which this extension does not make.
- [Holo](https://github.com/noppefoxwolf/holo) plays a video in the simulator through replacement types (`AnyCaptureDevice`, `AnyCaptureSessionContainer`) that the app aliases under `#if targetEnvironment(simulator)`. [iCimulator](https://github.com/YuigaWada/iCimulator) and [SimulatorCamera](https://github.com/Akylas/SimulatorCamera) also use their own session types fed from a Mac-side server, and CamBridge offers a drop-in `CamBridgeCaptureSession`. All change the app's code.
- So the library keeps AVFoundation's API and types: it swizzles the capture classes' methods and makes the cameras, formats, inputs, connections, photos and resolved photo settings as subclasses of AVFoundation's own classes, allocated without their framework initializer, so that `is AVCaptureDevice` and `as AVCapturePhoto` hold in the app. AVFoundation calls some of the replaced methods itself (a new `AVCapturePhotoOutput` reads the default camera's format); such a call, recognized by its return address in an AVFoundation image, gets AVFoundation's own answer, since a fake object lacks the private state it reads next.
- Decoding runs ahead of playback on its own queue because `copyNextSampleBuffer` took up to 0.7 s for one small frame on a fresh simulator on a loaded Mac; with read-ahead, the camera repeats a frame and keeps its rate instead.
- Frames are rendered with Core Image without color management, so the app gets the video's values as decoded; Core Image's kernels are compiled once before the first session starts, since the first render took 0.6 s on a fresh simulator.

## Tests

`bun test port/extensions/sim-camera` runs the build plan and cache key, the launch environment, the settings, the refusal of devices, the control file, and the activation against a mocked `vscode` and Xcode API. The Xcode extension's side (`launchSimulatorApp`, `launchEnvironment`) is tested in `port/extensions/xcode/test/run.test.ts`, `debug.test.ts`, `debug-output.test.ts` and `diagnostics.test.ts`.

The proof runs the library for real: `RSCODE_SIM_CAMERA_PROOF=1 bun test port/extensions/sim-camera/test/proof.test.ts`. It builds the library, makes two synthetic videos with `test/fixtures/make-video.swift`, creates its own simulator, and runs `test/fixtures/SimCameraFixture` (a camera app that knows nothing of the library and prints what it receives) through the Xcode extension's real `launchSimulatorApp`, which builds, installs and launches it; the lines are read through `observeAppOutput`. It checks the frame rate, size, pixel format, orientation, mirroring, photo, preview and a live video switch, and removes the simulator, its files and the fixture's DerivedData folder at the end (it stops if that folder already exists). It needs Xcode and checks for 6 GB of free disk first.
