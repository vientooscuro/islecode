# Core ML Inspector

A read-only editor for Core ML models and a view that lists them, so that a model can be checked without Xcode's model viewer: what it is, what it takes and gives, which device runs each operation and how fast it predicts on this Mac.

## The editor

Opens a `.mlmodel` file, an `.mlpackage` (through its `Manifest.json` or its `Data/com.apple.CoreML/model.mlmodel`) and an `.mlmodelc` (through its `coremldata.bin`). Open in Core ML Inspector, in the Explorer's context menu, opens a package or a compiled folder itself.

- Header: the model type (Neural Network, ML Program, Pipeline and the other `Model.Type` cases), the specification version with its Core ML release, the minimum iOS and macOS, the size on disk (and of the weights of a package), compiled or not, updatable, the compute precision of a compiled model.
- Metadata: short description, author, version, license and the user-defined entries.
- Inputs, Outputs and States: name, type (`MultiArray (Float16 1 × 3 × 512 × 512)`, `Image (BGR 224 × 224)`, ...), and the constraints: pixel format, enumerated shapes and sizes, shape and size ranges (`1…∞`), default values, optional inputs. A multi-function model lists each function's.
- Structure: a network's layer count and layer types, an ML program's functions with their opset and operation types, a pipeline's models, a custom model's class, a classifier's labels.
- Files: every file with its size, and Reveal in Finder.
- Problems: what keeps the model from loading when the files show it. An encrypted compiled model shows its files and sizes only, with the reason; custom layers and custom models are named.

Run on This Mac (macOS, trusted workspace):

- Load: Core ML loads the model; the load time, or Core ML's reason why it cannot.
- Compute Plan (macOS 14.4 or later, `MLComputePlan`): for the chosen compute units, the share of operations (constants not counted) and of the estimated cost on the Neural Engine, the GPU and the CPU, the operations that cannot run on the Neural Engine by type and one by one, costliest first, and the number that could run there but are placed elsewhere. Earlier macOS versions get a message instead.
- Measure Latency: for each chosen setting (CPU Only, CPU and GPU, CPU and Neural Engine, All), the load time, the first prediction, then the median, the p90 (nearest rank), the range and the count of `rscode.coremlInspector.latencyIterations` timed predictions after three untimed ones, with inputs generated to fit the constraints (the default or smallest allowed shape and image size, noise for floats, zero for integers; optional inputs left out; a stateful model predicts with one state). The numbers are labeled as this Mac's, not an iPhone's. Cancel stops it between predictions.

A `.mlmodel` or `.mlpackage` is compiled first with `xcrun coremlcompiler compile` into the extension's global storage, in a folder named by the content hash of the model, so an unchanged model compiles once. At most six copies and `rscode.coremlInspector.compiledCacheLimit` megabytes (2048) are kept, the least recently used going first; Core ML: Remove Compiled Model Copies removes them all.

## The Core ML Models view

In the Explorer of an Xcode workspace (`rscode.xcode.active`), collapsed until opened. Every model of the workspace with its size, type and specification version; Sort By... orders by name, size, type, specification version or path (kept per workspace); a click opens the editor. Models are found by the workbench's file search (`workspace.findFiles`, ripgrep in its own thread) for `**/*.mlmodel`, `**/*.mlpackage/Manifest.json` and `**/*.mlmodelc/coremldata.bin`, without the folders of `rscode.coremlInspector.exclude` (build products, DerivedData, Pods, SourcePackages, archives and app bundles by default). Each model is then summarized from file headers and small files only, eight at a time.

## Performance

- Nothing runs at activation. The view searches the first time it shows and on Refresh; when hidden it drops its watcher, and a search cut short by hiding runs again when it shows. An editor reads its model when its page asks; a run is cancelled when the editor is hidden or closed.
- The specification is walked by position through a 16 KB window: field headers are read, bodies are skipped by length, so a network's weights are never read (a test reads a model with 4 MB of weights in less than 100 KB) and only the description, a few kilobytes, is read whole.
- Native work happens in one helper process per window, built once per Xcode version and kept alive between requests, ended after a quiet minute so that a loaded model does not stay in memory. Requests run one at a time, so a latency run is never measured next to other work. Content hashing is done there too, not on the extension host.

## Design notes

Read before writing it:

- Netron's Core ML reader (`source/coreml.js`): decodes the whole `Model` protobuf with a generated reader, finds a package's model through `Manifest.json`'s `rootModelIdentifier` and `itemInfoEntries[...].path` under `Data/`, and does not open compiled models (`metadata.json` of an `.mlmodelc` and `model.mil` are refused). The inspector takes the manifest lookup, with `Data/com.apple.CoreML/model.mlmodel` as the fallback, but walks the protobuf by field headers instead of decoding it: the view and the header need the version and the type, which are a few bytes, and a full decode would read the weights.
- coremltools: `_SPECIFICATION_VERSION_IOS_13` ... `_IOS_26` give the specification version to release table (1 is iOS 11 ... 10 is iOS 26), and `models/compute_plan.py` wraps `MLComputePlan`: per ML program operation `get_compute_device_usage_for_mlprogram_operation` and `get_estimated_cost_for_mlprogram_operation`, per neural network layer the device usage only. The helper makes the same calls through the Swift API and returns raw rows; the sums are `lib/plan.js`. `MLModel.get_spec` reads the whole specification, which this reader avoids.
- Apple's `coremlcompiler` and Xcode's model viewer: a compiled model has a `metadata.json` (`metadataOutputVersion` 3.0) with the availability per platform, the model type and a pipeline's structure, the layer or operation type histogram, the compute precision, the input and output schema and custom layers. The inspector reads it first for a compiled model, then the `ModelDescription` protobuf that `coremlcompiler` embeds in the top-level `coremldata.bin` for the exact shapes and ranges. That file's header is undocumented; its layout (a u64 name length at 0x1c, the names, the specification version as a u64, 32 reserved bytes, the u64 length of the description, the description) was read from `coremlcompiler` 3600's output for generated network, program and pipeline models and checked at every step, with a scan as fallback. Encrypted models are an opaque container that starts with `LMNE`, next to an `encryptionInfo` folder; they are never handed to Core ML here, since on a Mac `MLModel` refuses them (it needs the signed app's team) and `MLComputePlan` aborts the whole process on them. A crash of the helper still only fails the request in progress: the next one starts a new process. A compiled network whose `model.espresso.*` files are missing (removed or renamed by the app that ships it) is reported as unable to load for the same reason. Xcode's Performance report runs on a connected device; this extension measures this Mac only and says so.

Choices:

- The specification is read in JavaScript (`lib/protobuf.js`, `lib/spec.js`), not from `MLModelDescription` in the helper: it works without Xcode, without compiling and without loading, so a model that cannot load (custom layers, a missing linked model, an unknown layer) still shows everything its files hold, and it gives what `MLModelDescription` does not: the specification version, the model type, layer and operation types, a pipeline's models. The helper's description is used for what only Core ML knows, after Load.
- The helper is Swift compiled on the user's machine with the user's Xcode (`lib/helper-build.js`, the pattern of `port/extensions/xcode-previews/lib/kit-build.js`), keyed by the Xcode build, the macOS SDK, the architecture and the sources, deployment target macOS 13; nothing native ships. It speaks JSON lines over stdin and stdout (`helper/main.swift`); a cancel is read on the input thread and seen between predictions or operations, and a request not finished 5 s after its cancel kills the process.
- p90 is the nearest-rank percentile, so it is always a measured time. The first prediction is reported apart, since it may specialize the model for the device.

## Tests

`bun test port/extensions/coreml-inspector`: the reader on models the tests write field by field (`test/models.ts`) and on `coremlcompiler` outputs of them (`test/fixtures`), the cannot-load path, the helper protocol against a fake helper (`test/fake-helper.ts`), the helper build and the compile cache with a fake runner, the compute plan and latency statistics, discovery and the view, the editor's session, the page in headless Chrome, and one end-to-end test that builds the real helper and loads, plans and measures generated models (skipped, with the reason printed, without Xcode).
