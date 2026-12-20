// The frames: a video file decoded with AVAssetReader, played on a timer at the video's rate (or the configured one),
// turned the way each connection asks and rendered with Core Image into the pixel format each output asked for.
// Decoding runs on its own queue, everything else on one serial queue; the preview layers are updated on the main queue.
#import "SimCamera.h"
#include <stdatomic.h>
#include <sys/stat.h>

@interface RSCSource : NSObject
@property(nonatomic, readonly) NSString *path;
@property(nonatomic, readonly) double duration, fps;
@property(nonatomic, readonly) int rotation; // of the track's preferredTransform, clockwise
@property(nonatomic, readonly) CGSize size;  // decoded, before any rotation
@property(atomic) BOOL loop;
@property(atomic, readonly) BOOL ended;
@end

// Decoding runs ahead of playback on its own queue, a few frames deep: a decoder that stalls (600 ms for one frame was
// seen on a busy Mac) makes the camera repeat its last frame instead of delaying the frames the app gets.
@implementation RSCSource {
    AVAsset *_asset;
    AVAssetTrack *_track;
    AVAssetReader *_reader;
    AVAssetReaderTrackOutput *_output;
    double _start, _offset;
    dispatch_queue_t _decodeQueue;
    NSObject *_lock;
    NSMutableArray<NSArray *> *_frames; // @[time, CVPixelBuffer], in playback time, which grows across loops
    id _shown;
    NSUInteger _ahead, _generation;
    BOOL _filling;
}

- (instancetype)initWithPath:(NSString *)path loop:(BOOL)loop error:(NSString **)error {
    self = [super init];
    _path = path;
    _loop = loop;
    _lock = [NSObject new];
    _frames = [NSMutableArray array];
    _decodeQueue = dispatch_queue_create("dev.rscode.simcamera.decode", DISPATCH_QUEUE_SERIAL);
    if (![NSFileManager.defaultManager isReadableFileAtPath:path]) {
        *error = @"the file does not exist or cannot be read";
        return nil;
    }
    _asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:path] options:@{AVURLAssetPreferPreciseDurationAndTimingKey: @YES}];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    _track = [_asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
#pragma clang diagnostic pop
    if (!_track) {
        *error = @"it has no video track";
        return nil;
    }
    _start = CMTimeGetSeconds(_track.timeRange.start);
    _duration = CMTimeGetSeconds(_track.timeRange.duration);
    _fps = _track.nominalFrameRate > 0 ? _track.nominalFrameRate : 30;
    _size = _track.naturalSize;
    CGAffineTransform transform = _track.preferredTransform;
    _rotation = ((int)lround(atan2(transform.b, transform.a) * 180 / M_PI / 90) * 90 + 360) % 360;
    double bytes = MAX(1, _size.width * _size.height * 4);
    _ahead = (NSUInteger)MAX(2, MIN(8, 48e6 / bytes));
    if (![self openReader] || ![self decodeOne]) {
        *error = _reader.error.localizedDescription ?: @"it cannot be decoded";
        return nil;
    }
    return self;
}

- (void)dealloc {
    [_reader cancelReading];
}

// The reader is used on the decode queue only, after the first frame that init decodes.
- (BOOL)openReader {
    [_reader cancelReading];
    NSError *error;
    _reader = [AVAssetReader assetReaderWithAsset:_asset error:&error];
    _output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:_track outputSettings:@{
        (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
        (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
    }];
    _output.alwaysCopiesSampleData = NO;
    if (!_reader || ![_reader canAddOutput:_output]) return NO;
    [_reader addOutput:_output];
    return [_reader startReading];
}

// Decodes the next frame into the queue; at the end, starts the video again when it loops. NO when nothing is left.
- (BOOL)decodeOne {
    for (int attempt = 0; attempt < 2; attempt++) {
        CMSampleBufferRef sample;
        while (_reader.status == AVAssetReaderStatusReading && (sample = [_output copyNextSampleBuffer])) {
            CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
            if (buffer) {
                double time = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) - _start + _offset;
                @synchronized(_lock) {
                    [_frames addObject:@[@(time), (__bridge id)buffer]];
                }
                CFRelease(sample);
                return YES;
            }
            CFRelease(sample);
        }
        if (!self.loop || _duration <= 0 || ![self openReader]) break;
        _offset += _duration;
    }
    _ended = YES;
    return NO;
}

- (void)fill {
    NSUInteger generation;
    @synchronized(_lock) {
        if (_filling || _ended || _frames.count >= _ahead) return;
        _filling = YES;
        generation = _generation;
    }
    dispatch_async(_decodeQueue, ^{
        for (;;) {
            @synchronized(self->_lock) {
                if (generation != self->_generation || self->_frames.count >= self->_ahead) break;
            }
            if (![self decodeOne]) break;
        }
        @synchronized(self->_lock) {
            self->_filling = NO;
        }
    });
}

// The last frame due at `time` (playback seconds), or the one shown before while the decoder catches up.
- (CVPixelBufferRef)copyFrameAt:(double)time CF_RETURNS_RETAINED {
    CVPixelBufferRef buffer = NULL;
    @synchronized(_lock) {
        while (_frames.count && [_frames[0][0] doubleValue] <= time + 1e-6) {
            _shown = _frames[0][1];
            [_frames removeObjectAtIndex:0];
        }
        if (!_shown && _frames.count) _shown = _frames[0][1];
        if (_shown) buffer = CVPixelBufferRetain((__bridge CVPixelBufferRef)_shown);
    }
    [self fill];
    return buffer;
}

// Plays from the start again; the last frame stays on show until the first one is decoded.
- (void)rewind {
    @synchronized(_lock) {
        _generation++;
        [_frames removeAllObjects];
        _ended = NO;
    }
    dispatch_async(_decodeQueue, ^{
        self->_offset = 0;
        [self openReader];
    });
    [self fill];
}
@end

static dispatch_queue_t gQueue;
static dispatch_source_t gTimer, gControlTimer;
static double gInterval, gPlayhead, gLastTick;
static RSCSettings gSettings;
static RSCSource *gSource;
static NSString *gControlPath;
static struct timespec gControlTime;
static off_t gControlSize = -1;
static NSNumber *gRestart;
static CMVideoDimensions gNative = {1280, 720};
static NSObject *gCurrentLock;
static CIImage *gCurrent;
static atomic_bool gPreviewPending;
static uint64_t gFrames;

CIContext *RSCContext(void) {
    static CIContext *context;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // No color management: the app gets the video's values as decoded.
        context = [CIContext contextWithOptions:@{kCIContextWorkingColorSpace: NSNull.null, kCIContextOutputColorSpace: NSNull.null, kCIContextCacheIntermediates: @NO}];
    });
    return context;
}

static CIImage *Rotated(CIImage *image, int clockwise) {
    switch ((clockwise % 360 + 360) % 360) {
    case 90: image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationRight]; break;
    case 180: image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationDown]; break;
    case 270: image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationLeft]; break;
    default: break;
    }
    return image;
}

static CIImage *AtOrigin(CIImage *image) {
    CGRect extent = image.extent;
    return CGPointEqualToPoint(extent.origin, CGPointZero) ? image : [image imageByApplyingTransform:CGAffineTransformMakeTranslation(-extent.origin.x, -extent.origin.y)];
}

CMVideoDimensions RSCBufferDimensions(CMVideoDimensions landscape, CGFloat angle) {
    int quarter = ((int)lround(angle / 90) % 4 + 4) % 4;
    return quarter % 2 ? (CMVideoDimensions){landscape.height, landscape.width} : landscape;
}

// A connection at angle 90 (portrait) sees the video upright; at 0, the sensor's own landscape, it sees it turned a
// quarter counterclockwise, as a phone's camera does. Mirroring follows the rotation. A size fills it and crops.
CIImage *RSCOriented(CIImage *upright, CGFloat angle, BOOL mirror, CMVideoDimensions fill) {
    CIImage *image = Rotated(upright, (int)lround(angle) - 90);
    if (mirror) image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationUpMirrored];
    image = AtOrigin(image);
    if (fill.width > 0 && fill.height > 0) {
        CGSize size = image.extent.size;
        double scale = MAX(fill.width / size.width, fill.height / size.height);
        image = [image imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
        CGRect extent = image.extent;
        image = [image imageByApplyingTransform:CGAffineTransformMakeTranslation(-extent.origin.x - (extent.size.width - fill.width) / 2, -extent.origin.y - (extent.size.height - fill.height) / 2)];
        image = [image imageByCroppingToRect:CGRectMake(0, 0, fill.width, fill.height)];
    }
    return image;
}

CVPixelBufferRef RSCRender(CIImage *image, OSType format, CMVideoDimensions size) {
    static NSMutableDictionary<NSString *, id> *pools;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ pools = [NSMutableDictionary dictionary]; });
    NSString *key = [NSString stringWithFormat:@"%u-%d-%d", (unsigned)format, size.width, size.height];
    CVPixelBufferPoolRef pool;
    @synchronized(pools) {
        pool = (__bridge CVPixelBufferPoolRef)pools[key];
        if (!pool) {
            NSDictionary *attributes = @{
                (id)kCVPixelBufferPixelFormatTypeKey: @(format),
                (id)kCVPixelBufferWidthKey: @(size.width),
                (id)kCVPixelBufferHeightKey: @(size.height),
                (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                (id)kCVPixelBufferMetalCompatibilityKey: @YES,
            };
            if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attributes, &pool) != kCVReturnSuccess) return NULL;
            pools[key] = (__bridge_transfer id)pool;
        }
    }
    CVPixelBufferRef buffer = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &buffer) != kCVReturnSuccess) return NULL;
    CVBufferSetAttachment(buffer, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(buffer, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(buffer, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    [RSCContext() render:image toCVPixelBuffer:buffer bounds:CGRectMake(0, 0, size.width, size.height) colorSpace:nil];
    return buffer;
}

static NSString *Name(NSString *path) {
    return path.lastPathComponent ?: @"(none)";
}

static void Open(NSString *path) {
    if (!path.length) {
        gSource = nil;
        return;
    }
    NSString *error;
    RSCSource *source = [[RSCSource alloc] initWithPath:path loop:gSettings.loop error:&error];
    if (!source) {
        RSCLog(@"Cannot play %@: %@. The camera shows black frames.", Name(path), error);
        gSource = nil;
        return;
    }
    gSource = source;
    gPlayhead = 0;
    RSCLog(@"Playing %@: %.0fx%.0f, %.2f fps, %.2f s, loop %@.", Name(path), source.size.width, source.size.height, source.fps, source.duration, gSettings.loop ? @"on" : @"off");
}

static BOOL Truthy(NSString *value, BOOL fallback) {
    if (!value.length) return fallback;
    return !([value isEqualToString:@"0"] || [value.lowercaseString isEqualToString:@"false"] || [value.lowercaseString isEqualToString:@"no"]);
}

// The control file is JSON: {"video", "loop", "fps", "mirror", "rotation", "paused", "restart"}; a missing key keeps
// its value, and a new `restart` number plays the video from its start (lib/control.js writes it).
static void ReadControl(BOOL force) {
    if (!gControlPath) return;
    struct stat info;
    if (stat(gControlPath.fileSystemRepresentation, &info) != 0) return;
    if (!force && info.st_size == gControlSize && info.st_mtimespec.tv_sec == gControlTime.tv_sec && info.st_mtimespec.tv_nsec == gControlTime.tv_nsec) return;
    gControlSize = info.st_size;
    gControlTime = info.st_mtimespec;
    NSData *data = [NSData dataWithContentsOfFile:gControlPath];
    NSDictionary *control = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
    if (![control isKindOfClass:NSDictionary.class]) {
        RSCLog(@"The control file is not a JSON object: ignored.");
        return;
    }
    id loop = control[@"loop"], fps = control[@"fps"], mirror = control[@"mirror"], rotation = control[@"rotation"], paused = control[@"paused"], restart = control[@"restart"];
    if ([loop isKindOfClass:NSNumber.class]) {
        gSettings.loop = [loop boolValue];
        gSource.loop = gSettings.loop;
        // A video that ended while it did not loop plays again from its start once it loops.
        if (gSettings.loop && gSource.ended) {
            gPlayhead = 0;
            [gSource rewind];
        }
    }
    if ([fps isKindOfClass:NSNumber.class]) gSettings.fps = MAX(0, MIN([fps doubleValue], 240));
    if ([mirror isKindOfClass:NSNumber.class]) gSettings.mirror = [mirror boolValue];
    if ([rotation isKindOfClass:NSNumber.class]) gSettings.rotation = (([rotation intValue] / 90) * 90 % 360 + 360) % 360;
    if ([paused isKindOfClass:NSNumber.class]) gSettings.paused = [paused boolValue];
    if ([restart isKindOfClass:NSNumber.class] && ![restart isEqual:gRestart]) {
        if (gRestart) {
            gPlayhead = 0;
            [gSource rewind];
        }
        gRestart = restart;
    }
    NSString *video = control[@"video"];
    if ([video isKindOfClass:NSString.class] && ![video isEqualToString:gSource.path ?: @""]) {
        Open(video);
    }
}

CMVideoDimensions RSCOpenInitialVideo(void) {
    gQueue = dispatch_queue_create("dev.rscode.simcamera.engine", DISPATCH_QUEUE_SERIAL);
    gCurrentLock = [NSObject new];
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    gSettings.loop = Truthy(environment[@"RS_SIMCAM_LOOP"], YES);
    gSettings.mirror = Truthy(environment[@"RS_SIMCAM_MIRROR"], NO);
    gSettings.fps = MAX(0, MIN([environment[@"RS_SIMCAM_FPS"] doubleValue], 240));
    gSettings.rotation = (([environment[@"RS_SIMCAM_ROTATION"] intValue] / 90) * 90 % 360 + 360) % 360;
    gControlPath = environment[@"RS_SIMCAM_CONTROL"];
    Open(environment[@"RS_SIMCAM_VIDEO"]);
    ReadControl(YES);
    if (gSource) {
        BOOL turned = (gSource.rotation + gSettings.rotation) % 180 != 0;
        int width = (int)lround(turned ? gSource.size.height : gSource.size.width), height = (int)lround(turned ? gSource.size.width : gSource.size.height);
        gNative = (CMVideoDimensions){MAX(width, height), MIN(width, height)};
    }
    return gNative;
}

static CIImage *Upright(void) {
    CVPixelBufferRef frame = [gSource copyFrameAt:gPlayhead];
    if (!frame) {
        return [[CIImage imageWithColor:CIColor.blackColor] imageByCroppingToRect:CGRectMake(0, 0, gNative.height, gNative.width)];
    }
    CIImage *image = Rotated([CIImage imageWithCVPixelBuffer:frame options:@{kCIImageColorSpace: NSNull.null}], gSource.rotation + gSettings.rotation);
    CVPixelBufferRelease(frame);
    if (gSettings.mirror) image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationUpMirrored];
    return AtOrigin(image);
}

CIImage *RSCCurrentImage(void) {
    @synchronized(gCurrentLock) {
        return gCurrent;
    }
}

static NSString *Gravity(AVLayerVideoGravity gravity) {
    if ([gravity isEqualToString:AVLayerVideoGravityResizeAspectFill]) return kCAGravityResizeAspectFill;
    if ([gravity isEqualToString:AVLayerVideoGravityResize]) return kCAGravityResize;
    return kCAGravityResizeAspect;
}

static void Show(AVCaptureVideoPreviewLayer *layer, id image) {
    CALayer *frames = nil;
    for (CALayer *sublayer in layer.sublayers) {
        if ([sublayer.name isEqualToString:@"RSSimulatorCamera"]) frames = sublayer;
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (!frames) {
        frames = [CALayer layer];
        frames.name = @"RSSimulatorCamera";
        [layer insertSublayer:frames atIndex:0];
    }
    frames.frame = layer.bounds;
    frames.contentsGravity = Gravity(layer.videoGravity);
    frames.contents = image;
    [CATransaction commit];
}

// The picture a preview layer shows, at most 1280 pixels on its longer side.
static CGImageRef PreviewImage(CIImage *image) CF_RETURNS_RETAINED {
    CGFloat longest = MAX(image.extent.size.width, image.extent.size.height);
    if (longest > 1280) image = [image imageByApplyingTransform:CGAffineTransformMakeScale(1280 / longest, 1280 / longest)];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef picture = [RSCContext() createCGImage:image fromRect:image.extent format:kCIFormatBGRA8 colorSpace:space];
    CGColorSpaceRelease(space);
    return picture;
}

static double DesiredFPS(NSArray<RSCRunningSession *> *running) {
    if (gSettings.fps > 0) return gSettings.fps;
    for (RSCRunningSession *item in running) {
        if (item.device.rscFrameDurationSet) {
            double seconds = CMTimeGetSeconds(item.device.activeVideoMinFrameDuration);
            if (seconds > 0) return MIN(1 / seconds, 240);
        }
    }
    return gSource ? MIN(gSource.fps, 240) : 30;
}

static void Tick(void);

static void UpdateTimer(void) {
    NSArray<RSCRunningSession *> *running = RSCRunningSessions();
    if (!running.count) {
        if (gTimer) {
            dispatch_source_cancel(gTimer);
            gTimer = nil;
        }
        return;
    }
    double interval = 1 / DesiredFPS(running);
    if (gTimer && fabs(interval - gInterval) < 1e-9) return;
    if (!gTimer) {
        gTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, DISPATCH_TIMER_STRICT, gQueue);
        dispatch_source_set_event_handler(gTimer, ^{ Tick(); });
        gLastTick = CACurrentMediaTime();
        dispatch_resume(gTimer);
    }
    gInterval = interval;
    dispatch_source_set_timer(gTimer, dispatch_time(DISPATCH_TIME_NOW, 0), (uint64_t)(interval * NSEC_PER_SEC), NSEC_PER_MSEC);
}

static void Tick(void) {
    @autoreleasepool {
        NSArray<RSCRunningSession *> *running = RSCRunningSessions();
        double now = CACurrentMediaTime();
        double late = now - gLastTick - gInterval;
        if (!gSettings.paused) gPlayhead += now - gLastTick;
        gLastTick = now;
        CIImage *upright = Upright();
        double decoded = CACurrentMediaTime(), rendering = 0;
        @synchronized(gCurrentLock) {
            gCurrent = upright;
        }
        CMSampleTimingInfo timing = {CMTimeMakeWithSeconds(gInterval, 600000), CMClockGetTime(CMClockGetHostTimeClock()), kCMTimeInvalid};
        for (RSCRunningSession *item in running) {
            for (AVCaptureOutput *output in item.outputs) {
                if (![output isKindOfClass:AVCaptureVideoDataOutput.class]) continue;
                RSCFakeConnection *connection = RSCConnectionOf(output);
                if (!connection.rscEnabled) continue;
                CMVideoDimensions size = RSCBufferDimensions(item.dimensions, connection.rscAngle);
                OSType format = RSCPixelFormat((AVCaptureVideoDataOutput *)output);
                double renderStart = CACurrentMediaTime();
                CVPixelBufferRef buffer = RSCRender(RSCOriented(upright, connection.rscAngle, connection.isVideoMirrored, size), format, size);
                rendering += CACurrentMediaTime() - renderStart;
                if (!buffer) continue;
                CMVideoFormatDescriptionRef description = NULL;
                CMSampleBufferRef sample = NULL;
                CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, buffer, &description);
                if (description) CMSampleBufferCreateReadyWithImageBuffer(kCFAllocatorDefault, buffer, description, &timing, &sample);
                if (sample) {
                    RSCDeliver((AVCaptureVideoDataOutput *)output, sample);
                    CFRelease(sample);
                }
                if (description) CFRelease(description);
                CVPixelBufferRelease(buffer);
            }
            bool idle = false;
            if (item.layers.count && atomic_compare_exchange_strong(&gPreviewPending, &idle, true)) {
                NSMutableArray *updates = [NSMutableArray array];
                for (AVCaptureVideoPreviewLayer *layer in item.layers) {
                    RSCFakeConnection *connection = RSCConnectionOf(layer);
                    CGImageRef picture = PreviewImage(RSCOriented(upright, connection.rscAngle, connection.isVideoMirrored, (CMVideoDimensions){0, 0}));
                    if (picture) [updates addObject:@[layer, (__bridge_transfer id)picture]];
                }
                dispatch_async(dispatch_get_main_queue(), ^{
                    for (NSArray *update in updates) Show(update[0], update[1]);
                    atomic_store(&gPreviewPending, false);
                });
            }
        }
        if (gFrames++ == 0) {
            RSCLog(@"First frame at %.2f fps.", 1 / gInterval);
        }
        // A frame that comes three intervals late is reported (at most every 5 s), with where this one spent its time.
        static double reported;
        double spent = CACurrentMediaTime() - now;
        if ((late > 2 * gInterval || spent > 2 * gInterval) && now - reported > 5) {
            reported = now;
            RSCLog(@"Frame late by %.0f ms; this one took %.0f ms (decode %.0f, render %.0f).", MAX(late, 0) * 1000, spent * 1000, (decoded - now) * 1000, rendering * 1000);
        }
    }
}

void RSCEngineSessionsChanged(void) {
    dispatch_async(gQueue, ^{ UpdateTimer(); });
}

void RSCEngineStart(void) {
    // Core Image compiles its kernels on first use, which took 0.6 s on a fresh simulator: done before the app asks.
    dispatch_async(gQueue, ^{
        @autoreleasepool {
            CIImage *upright = Upright();
            CMVideoDimensions size = RSCBufferDimensions(gNative, 90);
            for (NSNumber *format in @[@(kCVPixelFormatType_32BGRA), @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange), @(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange)]) {
                CVPixelBufferRef buffer = RSCRender(RSCOriented(upright, 90, NO, size), format.unsignedIntValue, size);
                if (buffer) CVPixelBufferRelease(buffer);
            }
            CGImageRef picture = PreviewImage(RSCOriented(upright, 90, YES, (CMVideoDimensions){0, 0}));
            if (picture) CGImageRelease(picture);
        }
    });
    if (!gControlPath) return;
    gControlTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gQueue);
    dispatch_source_set_event_handler(gControlTimer, ^{
        @autoreleasepool {
            ReadControl(NO);
            if (gTimer) UpdateTimer();
        }
    });
    dispatch_source_set_timer(gControlTimer, dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC), 250 * NSEC_PER_MSEC, 50 * NSEC_PER_MSEC);
    dispatch_resume(gControlTimer);
}
