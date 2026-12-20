# Metal Sandbox

Runs a Metal shader of the open `.metal` file on test images with this Mac's GPU and shows the result and its GPU time, without building the app. Metal: Open in Sandbox (the editor title button, the editor and Explorer context menus, the Command Palette) opens a panel beside the editor.

## Kernels

The panel lists the kernels of the file, parsed from its source and the headers it includes:

- Compute kernels (`kernel void` or `[[kernel]]`): `texture2d<float or half>` arguments with `access::read` or `access::sample` are inputs, those with `access::write` or `access::read_write` are outputs, `sampler` arguments get a linear clamp-to-edge sampler, `[[buffer(n)]]` references are parameters, built-in attributes (`thread_position_in_grid` and the others) are left to the dispatch. A template kernel runs through its explicit instantiations, named by `[[host_name("...")]]`.
- Core Image kernels, for `CIKernel(functionName:fromMetalLibraryData:)`: `[[stitchable]]` functions and the functions of a `namespace coreimage` block (built with `-fcikernel` and linked with `-cikernel`). One with `sample_t` arguments is a color kernel, one with `sampler` arguments a general kernel, one that returns `float2` and takes a `destination` a warp kernel of one input image. In a `namespace coreimage` block a function another one calls, or that returns another type, is a helper and is not listed.

A kernel the sandbox cannot run is listed under Not Runnable with the reason: a pointer or threadgroup memory argument, a texture that is not a float or half `texture2d`, a type the file does not declare, no texture to show, a stitchable function without Core Image arguments (a SwiftUI shader), and so on.

## Inputs, Output and Parameters

- Each input texture takes a generated pattern (Gradient, Checkerboard, Color Bars, Face, Noise) in one of six sizes, or an image (PNG, JPEG, HEIC and whatever else ImageIO reads, turned upright, at most 8192 pixels a side). Images are RGBA8 as stored, without color conversion, as a camera buffer reaches a kernel.
- The output is as large as the first input, another input, or one of the six sizes. Outputs are RGBA16Float, so the probe shows values outside 0...1.
- Parameters get a control per member: a slider and a field for `float` and `half`, a field for integers (rounded and clamped to the type), a checkbox for `bool`, fields per component for vectors and matrices, a color well too for a `float3` or `float4` whose name says color or tint. Structs and fixed arrays, nested, are walked; a member initializer (`float amount = 0.25;`) is its default. A member of a type the parser does not know stays zero. Function constants (`constant T name [[function_constant(n)]]`) get controls too.
- The values, the inputs and the output size are kept per kernel in the workspace.

The helper writes values into buffers by the compute pipeline's reflection (`MTLBufferBinding.bufferStructType`): offsets, padding and `float3` alignment come from the compiler, not from a layout of our own.

## Result

The Output, the Input or their Difference (with a gain) is shown, scaled down to 1024 pixels a side. A click is a pixel probe: the exact values of every output at that pixel and of every input at the same place, read from the textures. The GPU time is `gpuEndTime - gpuStartTime` of each command buffer, the median, the 90th percentile and the minimum of `rscode.metalSandbox.iterations` runs after one warm-up run, on this Mac's GPU, which is named: a phone's GPU differs, so compare numbers on one machine. A run longer than 3 seconds in all stops with the samples it has.

## Compiling

The file is compiled as saved with `xcrun -sdk macosx metal` (with `-fcikernel` for a `namespace coreimage` block), its folder and `rscode.metalSandbox.includePaths` as include paths, plus `rscode.metalSandbox.compilerArguments`. Errors and warnings appear in the editor at their line and column; an error in a header also marks the `#include` line of the file; an error inside the Metal headers moves to the user line its notes name. The sandbox compiles for macOS: when an error looks like an iOS-only feature (imageblocks, raster order groups, tile functions), the panel says so; `#if defined(__ENVIRONMENT_IPHONE_OS_VERSION_MIN_REQUIRED__)` keeps such code out of the macOS build. A missing Metal toolchain is named with its install command (`xcodebuild -downloadComponent MetalToolchain`). Xcode links every `.metal` file of a target into one library, so a function a header declares may be defined in another file: when the link misses a symbol, the sandbox compiles the `.metal` files in the folders of the included headers and of the include paths (at most 32) and links those that compile; the result names them.

Saving the file or a header it includes compiles and runs again after 300 ms; a run in flight is cancelled by a newer one, in the compiler and in the helper. Nothing runs while the panel is hidden; what was asked meanwhile runs when it shows.

## Settings

| Setting | Default | |
|---|---|---|
| `rscode.metalSandbox.includePaths` | `[]` | Folders for `#include`, after the file's folder; `${workspaceFolder}` and `~` expand |
| `rscode.metalSandbox.compilerArguments` | `[]` | Extra arguments for `metal`, such as `-DSANDBOX=1` |
| `rscode.metalSandbox.iterations` | `20` | Timed runs per result |
| `rscode.metalSandbox.runOnSave` | `true` | Compile and run again on save |

## Cost

- The helper (`helper/*.swift`) is compiled once with the user's own Xcode into the extension's global storage, keyed by a hash of the Xcode build, the macOS SDK, the architecture and its sources (`lib/helper-build.js`, the pattern of `xcode-previews/lib/kit-build.js`); a new build removes the older ones. About 7 s on an M3 Max, once.
- One helper process per panel, alive while the panel is open and spoken to in JSON lines over stdio; closing the panel ends it. Inputs stay on the GPU between runs while they are used, and an input preview is sent to the page only when it changes.
- The extension host does no synchronous I/O: files are read with `fs.promises`, the compiler and the helper are child processes, and the preview PNGs are encoded in the helper.

## Design notes

Read before writing it, as AGENTS.md asks:

- Shader Toy (`stevensona/shader-toy`, README): a GLSL preview in a webview; `#iUniform float x = 1.0 in { 0.0, 5.0 }` declares a uniform with a slider, `#iChannel0 "file://..."` binds a texture, it reloads on save or on edit after a delay, compile errors become editor diagnostics, and a stats panel shows the frame time. Taken: reload on save with a delay, errors as diagnostics, the time shown with the image, a control per uniform. Not taken: comment directives for controls and textures; the sandbox infers controls from the kernel's own argument types so the shader stays as the app ships it, and the GPU time is the command buffer's, not the frame rate of a browser.
- MetalPetal (`MetalPetal/MetalPetal`, `Frameworks/MetalPetal/MTIFunctionArgumentsEncoder.m`): matches parameters to a function's `MTLArgument`s by name through reflection, encodes scalars by `bufferDataType`, and refuses a value whose size differs from `bufferDataSize`. Taken: reflection as the source of truth for buffer layout. Extended: structs, arrays and matrices are written member by member from `MTLStructType` offsets, by binding index, and a missing member is zero.
- Apple's Core Image documentation for `CIKernel(functionName:fromMetalLibraryData:)`: Metal Core Image kernels are compiled with `-fcikernel` and linked with `-cikernel`; `sampler`, `sample_t` and `destination` are the image types; color, general and warp kernels load alike. Taken: the two flags for a `namespace coreimage` block, a plain build for `[[stitchable]]` ones, and the kernel kind from the argument types. Inputs are flipped upright for Core Image (a `CIImage` of a texture starts at the bottom row) and the result is rendered back with `CIRenderDestination.isFlipped`, with color management off so a kernel sees the bytes a compute kernel sees.

Compute dispatch: `dispatchThreads` over the output size, threadgroups `threadExecutionWidth` wide and `maxTotalThreadsPerThreadgroup / threadExecutionWidth` tall; `dispatchThreadgroups` on a GPU without non-uniform threadgroups.

## Tests

`bun test port/extensions/metal-sandbox`: the signature parser (compute and Core Image, attributes, templates, includes), the parameter controls and value trees, the compiler output to diagnostics (recorded output), the helper protocol against a fake helper, the build cache key and the build, debounce and cancel, the session with fake services, the page in headless Chrome, the extension against a fake `vscode`, and an end-to-end run that builds the real helper and runs a compute kernel and two Core Image kernels on this Mac's GPU (skipped with the reason when Xcode or the Metal toolchain is missing).
