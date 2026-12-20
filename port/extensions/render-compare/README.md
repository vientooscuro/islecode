# Render Compare

Shows whether a change damaged the picture: the same fixtures rendered by two builds (the production one and a branch), compared as two pictures, two videos or two folders of them, with the metrics a picture-quality report needs and pass or fail against thresholds. macOS with Xcode only: the decoding and the metrics run in a helper built from `helper/*.swift` with the user's own Xcode.

## Opening a Comparison

- Explorer: Select for Render Compare on A, then Render Compare with Selected on B, as the editor's Select for Compare. With two items selected, Render Compare Selected.
- Command palette: Render Compare: Compare Two Renders... asks for A (the reference) and B, files or folders.
- Scripts and tasks: the command `rscode.renderCompare.comparePaths` takes two paths, absolute or relative to the first workspace folder (from a keybinding's `args` or another extension). From a shell, the link `<product URL scheme>://rscode.render-compare/compare?a=<absolute path>&b=<absolute path>` opens the same panel; a link opens absolute paths only.

Two pictures, two videos or two folders open in one panel each; anything else is refused with a message.

## The Viewer

- Side by Side, Swipe (a divider to drag), Onion Skin (the opacity of B), Difference (a luma heat map of |ΔY'| or the per-channel |ΔR|, |ΔG|, |ΔB| as a color, times a gain from ×1 to ×64, black up to a threshold in 8-bit levels) and Blink (every 250, 500 or 1000 ms, paused, or swapped with Space).
- One zoom and pan for both sides: Fit (0), 100% (1), + and −, the wheel with a modifier or a pinch to zoom at the pointer, a drag or the wheel to pan. From 100% the pixels are drawn nearest neighbour; at a zoom above the preview's resolution the page asks for the region in view at that zoom, at full resolution from 100%.
- The probe: the exact values of A and B and their difference under the pointer, read by the helper from the decoded pictures (8-bit levels; three decimals for a 16-bit picture). Jump to Max Difference centers the first pixel with the largest difference at 800% or more.
- Under the view: the metrics, Pass or Fail with the reasons, and the notes on the pair (sizes, formats, color spaces, depths, orientations that differ).

## Metrics

All values are in 8-bit levels (0 to 255), whatever the depth of the source, so an 8-bit PNG, a 16-bit one and a 10-bit video read alike.

- Max and mean absolute difference over R, G, B and A, with the position of the maximum.
- PSNR over R, G and B: 10 log10(255² / MSE), ∞ for identical pictures. It matches ffmpeg's `psnr` filter on the same pictures with alpha dropped (the e2e test checks it when ffmpeg is installed).
- SSIM of the luma Y' = 0.2126 R' + 0.7152 G' + 0.0722 B' (BT.709 weights on the stored, gamma-encoded values): Wang, Bovik, Sheikh and Simoncelli (2004), an 11 × 11 Gaussian window with sigma 1.5, K1 = 0.01, K2 = 0.03, L = 255, population moments, the mean over the positions where the window fits; that is scikit-image's `structural_similarity(gaussian_weights=True, sigma=1.5, use_sample_covariance=False, data_range=255)` and the original `ssim_index.m` without its downsampling. Computed in 32-bit floats, it agrees with a double-precision reference (`test/reference.ts`) to 1e-5. A picture smaller than the window has no SSIM, and its SSIM check is left out.
- The share of pixels with a channel more than `rscode.renderCompare.pixelThreshold` levels apart.
- Pictures of different sizes are reported (and shown from the top left corner), not measured; an unreadable file is an error of its pair, never of the panel.
- Both pictures are decoded into A's RGB color space (sRGB for a gray or CMYK A) and into 16 bits when either has more than 8, premultiplied by alpha as Core Graphics stores them, so equal values mean equal pixels.

## Videos

- The first video track of each file. A is the timeline: each of its frames is paired with the frame of B nearest in presentation time, both counted from their own first frame; frames of A after the end of B are not compared. Different frame rates, counts, durations or start times are listed in the notes, with how many frames of B are paired twice or not at all.
- A slider, Previous and Next (the arrow keys) step and scrub through the pairs; a frame pair is decoded on demand, whole up to 4096 pixels on the longer side.
- Per frame: max and mean difference, PSNR, SSIM and the share of different pixels of the luma, and the flicker: the mean absolute difference, in luma levels, between how A changed from its previous frame and how B changed from its own. The graph shows any of them per frame (a click goes to that frame), the Worst Frames buttons go to the frames with the lowest SSIM, then PSNR, then the highest flicker. The pair's result is its worst frame for each metric.
- The metrics are computed on decoded values: the luma plane of a 10-bit 4:2:0 video-range decode (`420YpCbCr10BiPlanarVideoRange`) by AVAssetReader, in 8-bit units (the 10-bit code value / 4), without tone mapping. So an HDR (PQ or HLG) pair is compared on its signal values, an 8-bit pair exactly, and the alpha of HEVC with alpha is left out of the metrics.
- The frames shown come from AVAssetImageGenerator at the exact frame time without the track's transform (so a pixel is where the metrics read it); HDR is tone-mapped to SDR by its ForceSDR policy, and HEVC with alpha is shown over a checkerboard. H.264, HEVC, HEVC with alpha, PQ and HLG are tested.

## Folders

Pairs match by path relative to the folder, then, among the rest, by a file name unique on both sides; hidden files, `node_modules`, `.git` and `DerivedData` are skipped, and the files without a pair are listed under the table. The pairs are measured one after the other into a table that sorts by any column (Result, Max, Mean, PSNR, SSIM, Different, Flicker), each with Pass, Fail or Error and the reasons, Open Pair (or a double click) opening the pair in its own panel. Export Summary writes Markdown for a test report: the folders, the date, the thresholds, the counts, the table of every pair, the worst pairs with their reasons and the unmatched files.

## Settings

`rscode.renderCompare.pixelThreshold` (2) sets when a pixel differs. A pair fails when its PSNR is below `rscode.renderCompare.minPsnr` (40 dB), its SSIM below `rscode.renderCompare.minSsim` (0.99), more than `rscode.renderCompare.maxDifferentPixels` percent (0.1) of its pixels differ, or, when set, its max difference is above `rscode.renderCompare.maxAbsDifference`, its mean difference above `rscode.renderCompare.maxMeanAbsDifference` or its flicker above `rscode.renderCompare.maxFlicker`. `null` leaves a check out. A change of a threshold changes the verdicts at once; a change of the pixel threshold measures again.

## Performance

- One helper process per panel, started at the first need, over stdio JSON lines; closing the panel ends it. Every request is cancellable: a new region, probe or frame replaces the one in flight, and hiding the panel cancels everything. The page is not kept while the panel is hidden (`retainContextWhenHidden` is off), so nothing runs: shown again, it gets what was computed and the work goes on where it stopped (the next pair of a folder, the first frame not measured of a video).
- A picture above 64 MB decoded lives in an unlinked temporary file mapped shared, which the system can write out instead of growing the helper's memory. A non-interlaced PNG in the pair's RGB color space streams into it row by row from the mapped file (`helper/PNGStream.swift`), never existing twice in memory; ImageIO decodes other files whole. The page gets a preview of at most 2048 pixels on the longer side and, when zoomed in, the region in view at its zoom (at most 2048 × 2048 pixels).
- The metrics run in bands of rows on all cores at user-initiated priority; SSIM keeps only a band and its 10-row halo per core and runs each tap as a vDSP multiply-add over a row.
- Measured on an M-series Mac with 14 cores under load from other work, helper alone: a 48 MP pair of generated PNGs decodes in 0.6 s and measures in 0.16 s, 113 MB peak memory footprint (148 MB with the previews and a region); a 200 MP pair decodes in 4.9 s, measures in 0.4 s, 219 MB footprint; a 10 s 1080p pair (H.264 against HEVC, 300 frames) measures in 1.9 s, 87 MB footprint. Through ImageIO alone one 48 MP PNG took 389 MB of footprint.

## Design notes

Read before writing it:

- pixelmatch (mapbox): a per-pixel perceptual threshold, anti-aliasing detection, and a diff picture that draws differing pixels in one color over a faded original. Render Compare keeps the per-pixel threshold but on raw channel levels, not a perceptual distance, because a render regression of one level in a camera pipeline is exactly what has to show; the difference view grades the size of each difference (heat map with a gain) instead of a single color, and anti-aliasing is not ignored, since a change of edge rendering is a change.
- odiff: the same perceptual (YIQ) threshold, a layout difference reported as a result of its own rather than compared, SIMD and a long-lived server process to avoid a spawn per comparison. Render Compare reports a size difference the same way, and keeps one long-lived helper per panel.
- ffmpeg's `psnr`, `ssim` filters and framesync: PSNR as 10 log10(MAX² / MSE) over the planes (the e2e test checks the helper against it), SSIM on 8 × 8 blocks (`vf_ssim.c`), and two inputs paired by timestamp with `ts_sync_mode` and `shortest`. Render Compare's PSNR is ffmpeg's; its SSIM is the Gaussian-window one of the paper and scikit-image, the standard a report can cite, so its numbers are not ffmpeg's `ssim`; its time alignment is framesync's `nearest` with `shortest`, A being the main input.
- Kaleidoscope and Beyond Compare's picture compare: two-up, swipe, onion skin and blink views with one zoom, and a difference mode with a tolerance. Render Compare has the same views plus a pixel probe and the metrics.

The helper is Swift built with the user's Xcode, cached under global storage by a hash of the compiler version and its sources, as `port/extensions/xcode-previews` builds its kit (`lib/helper-build.js`). ffmpeg is not used: it is not on every Mac, it would decode HEVC with alpha and Apple's HDR formats differently from the system, and AVFoundation and ImageIO decode what the app under test itself decodes, with the hardware decoder. The page computes the difference view from the PNG data it is sent (the browser converts a tagged color space for display), so the heat map follows what is shown; the exact numbers are the helper's metrics and probe.
