// AVCaptureSession, its outputs, their connections and the preview layer. A session keeps its inputs and outputs here
// instead of in AVFoundation, whose graph has no camera on the simulator; a session that runs with a fake video input
// is handed to the engine, which renders the frames.
#import "SimCamera.h"
#include <stdatomic.h>

@interface RSCSessionState : NSObject
@property(nonatomic, strong) NSMutableArray<AVCaptureInput *> *inputs;
@property(nonatomic, strong) NSMutableArray<AVCaptureOutput *> *outputs;
@property(nonatomic, strong) NSHashTable<AVCaptureVideoPreviewLayer *> *layers;
@property(nonatomic, copy) AVCaptureSessionPreset preset;
@property(nonatomic) BOOL running;
@end
@implementation RSCSessionState
@end

@interface RSCOutputState : NSObject {
    @public atomic_bool _inFlight;
}
@property(nonatomic, strong) RSCFakeConnection *connection;
@property(nonatomic, weak) AVCaptureSession *session;
@property(nonatomic, weak) id<AVCaptureVideoDataOutputSampleBufferDelegate> delegate;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic) OSType pixelFormat;
@property(nonatomic, copy) NSArray<AVMetadataObjectType> *metadataTypes;
@end
@implementation RSCOutputState
@end

@implementation RSCRunningSession
@end

@interface RSCFakeConnection ()
@property(nonatomic, weak) AVCaptureSession *rscSession;
@property(nonatomic, weak) AVCaptureOutput *rscOutput;
@property(nonatomic, weak) AVCaptureVideoPreviewLayer *rscLayer;
@end

static RSCFakeDevice *VideoDevice(AVCaptureSession *session);

@implementation RSCFakeConnection {
    AVCaptureVideoStabilizationMode _stabilization;
    BOOL _intrinsics;
}
+ (instancetype)rsc_connectionWithAngle:(CGFloat)angle {
    RSCFakeConnection *connection = [self alloc];
    connection.rscAngle = angle;
    connection.rscAutoMirror = YES;
    connection.rscEnabled = YES;
    RSCKeep(connection);
    return connection;
}
- (BOOL)rscFront {
    AVCaptureSession *session = self.rscSession;
    return session && VideoDevice(session).position == AVCaptureDevicePositionFront;
}
- (NSArray<AVCaptureInputPort *> *)inputPorts { return @[]; }
- (AVCaptureOutput *)output { return self.rscOutput; }
- (AVCaptureVideoPreviewLayer *)videoPreviewLayer { return self.rscLayer; }
- (BOOL)isEnabled { return self.rscEnabled; }
- (void)setEnabled:(BOOL)enabled { self.rscEnabled = enabled; }
- (BOOL)isActive { return self.rscSession != nil; }
- (NSArray<AVCaptureAudioChannel *> *)audioChannels { return @[]; }
- (BOOL)isVideoOrientationSupported { return YES; }
- (AVCaptureVideoOrientation)videoOrientation {
    switch ((int)lround(self.rscAngle) % 360) {
    case 90: return AVCaptureVideoOrientationPortrait;
    case 180: return AVCaptureVideoOrientationLandscapeLeft;
    case 270: return AVCaptureVideoOrientationPortraitUpsideDown;
    default: return AVCaptureVideoOrientationLandscapeRight;
    }
}
- (void)setVideoOrientation:(AVCaptureVideoOrientation)orientation {
    switch (orientation) {
    case AVCaptureVideoOrientationPortrait: self.rscAngle = 90; break;
    case AVCaptureVideoOrientationLandscapeLeft: self.rscAngle = 180; break;
    case AVCaptureVideoOrientationPortraitUpsideDown: self.rscAngle = 270; break;
    default: self.rscAngle = 0; break;
    }
}
- (BOOL)isVideoRotationAngleSupported:(CGFloat)angle { return fmod(angle, 90) == 0; }
- (CGFloat)videoRotationAngle { return self.rscAngle; }
- (void)setVideoRotationAngle:(CGFloat)angle {
    if (fmod(angle, 90) != 0) [NSException raise:NSInvalidArgumentException format:@"Unsupported videoRotationAngle %f", angle];
    self.rscAngle = fmod(fmod(angle, 360) + 360, 360);
}
- (BOOL)isVideoMirroringSupported { return YES; }
- (BOOL)isVideoMirrored { return self.rscAutoMirror && self.rscLayer ? self.rscFront : self.rscMirrored; }
- (void)setVideoMirrored:(BOOL)mirrored {
    self.rscAutoMirror = NO;
    self.rscMirrored = mirrored;
}
- (BOOL)automaticallyAdjustsVideoMirroring { return self.rscAutoMirror; }
- (void)setAutomaticallyAdjustsVideoMirroring:(BOOL)value { self.rscAutoMirror = value; }
- (BOOL)isVideoStabilizationSupported { return NO; }
- (AVCaptureVideoStabilizationMode)preferredVideoStabilizationMode { return _stabilization; }
- (void)setPreferredVideoStabilizationMode:(AVCaptureVideoStabilizationMode)mode { _stabilization = mode; }
- (AVCaptureVideoStabilizationMode)activeVideoStabilizationMode { return AVCaptureVideoStabilizationModeOff; }
- (BOOL)isCameraIntrinsicMatrixDeliverySupported { return NO; }
- (BOOL)isCameraIntrinsicMatrixDeliveryEnabled { return _intrinsics; }
- (void)setCameraIntrinsicMatrixDeliveryEnabled:(BOOL)enabled { _intrinsics = enabled; }
- (BOOL)isVideoFieldModeSupported { return NO; }
- (NSString *)description { return [NSString stringWithFormat:@"<RSCFakeConnection angle %.0f mirrored %d>", self.rscAngle, self.isVideoMirrored]; }
@end

static NSObject *gLock;
static NSHashTable<AVCaptureSession *> *gRunning;
static NSHashTable<AVCaptureSession *> *gSessions;
static const char kSessionKey, kOutputKey, kLayerKey;

static RSCSessionState *StateOf(AVCaptureSession *session) {
    @synchronized(gLock) {
        RSCSessionState *state = objc_getAssociatedObject(session, &kSessionKey);
        if (!state) {
            state = [RSCSessionState new];
            state.inputs = [NSMutableArray array];
            state.outputs = [NSMutableArray array];
            state.layers = [NSHashTable weakObjectsHashTable];
            state.preset = AVCaptureSessionPresetHigh;
            objc_setAssociatedObject(session, &kSessionKey, state, OBJC_ASSOCIATION_RETAIN);
            [gSessions addObject:session];
        }
        return state;
    }
}

static RSCOutputState *OutputState(AVCaptureOutput *output) {
    @synchronized(gLock) {
        RSCOutputState *state = objc_getAssociatedObject(output, &kOutputKey);
        if (!state) {
            state = [RSCOutputState new];
            state.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
            if ([output isKindOfClass:AVCaptureVideoDataOutput.class] || [output isKindOfClass:AVCapturePhotoOutput.class]) {
                state.connection = [RSCFakeConnection rsc_connectionWithAngle:0];
                state.connection.rscOutput = output;
            }
            objc_setAssociatedObject(output, &kOutputKey, state, OBJC_ASSOCIATION_RETAIN);
        }
        return state;
    }
}

static RSCFakeDevice *VideoDevice(AVCaptureSession *session) {
    @synchronized(gLock) {
        for (AVCaptureInput *input in StateOf(session).inputs) {
            if ([input isKindOfClass:AVCaptureDeviceInput.class] && RSCIsFakeDevice(((AVCaptureDeviceInput *)input).device)) {
                return (RSCFakeDevice *)((AVCaptureDeviceInput *)input).device;
            }
        }
        return nil;
    }
}

RSCFakeConnection *RSCConnectionOf(id outputOrLayer) {
    if (!outputOrLayer) return nil;
    if ([outputOrLayer isKindOfClass:AVCaptureVideoPreviewLayer.class]) {
        return objc_getAssociatedObject(outputOrLayer, &kLayerKey);
    }
    return OutputState(outputOrLayer).connection;
}

AVCaptureSession *RSCSessionOf(AVCaptureOutput *output) {
    return OutputState(output).session;
}

OSType RSCPixelFormat(AVCaptureVideoDataOutput *output) {
    return OutputState(output).pixelFormat;
}

static CMVideoDimensions PresetDimensions(AVCaptureSessionPreset preset, CMVideoDimensions active) {
    NSDictionary<AVCaptureSessionPreset, NSValue *> *sizes = @{
        AVCaptureSessionPreset3840x2160: [NSValue valueWithCGSize:CGSizeMake(3840, 2160)],
        AVCaptureSessionPreset1920x1080: [NSValue valueWithCGSize:CGSizeMake(1920, 1080)],
        AVCaptureSessionPreset1280x720: [NSValue valueWithCGSize:CGSizeMake(1280, 720)],
        AVCaptureSessionPresetiFrame1280x720: [NSValue valueWithCGSize:CGSizeMake(1280, 720)],
        AVCaptureSessionPresetiFrame960x540: [NSValue valueWithCGSize:CGSizeMake(960, 540)],
        AVCaptureSessionPreset640x480: [NSValue valueWithCGSize:CGSizeMake(640, 480)],
        AVCaptureSessionPreset352x288: [NSValue valueWithCGSize:CGSizeMake(352, 288)],
        AVCaptureSessionPresetMedium: [NSValue valueWithCGSize:CGSizeMake(480, 360)],
        AVCaptureSessionPresetLow: [NSValue valueWithCGSize:CGSizeMake(192, 144)],
    };
    NSValue *size = preset ? sizes[preset] : nil;
    return size ? (CMVideoDimensions){(int32_t)size.CGSizeValue.width, (int32_t)size.CGSizeValue.height} : active;
}

NSArray<RSCRunningSession *> *RSCRunningSessions(void) {
    NSMutableArray *running = [NSMutableArray array];
    @synchronized(gLock) {
        for (AVCaptureSession *session in gRunning) {
            RSCFakeDevice *device = VideoDevice(session);
            if (!device) continue;
            RSCSessionState *state = StateOf(session);
            RSCRunningSession *item = [RSCRunningSession new];
            item.session = session;
            item.device = device;
            item.dimensions = PresetDimensions(state.preset, device.rscDimensions);
            item.outputs = [state.outputs copy];
            item.layers = state.layers.allObjects;
            [running addObject:item];
        }
    }
    return running;
}

void RSCActiveFormatChanged(AVCaptureDevice *device) {
    @synchronized(gLock) {
        for (AVCaptureSession *session in gSessions) {
            if (VideoDevice(session) == device) StateOf(session).preset = AVCaptureSessionPresetInputPriority;
        }
    }
}

void RSCDeliver(AVCaptureVideoDataOutput *output, CMSampleBufferRef buffer) {
    RSCOutputState *state = OutputState(output);
    id<AVCaptureVideoDataOutputSampleBufferDelegate> delegate = state.delegate;
    dispatch_queue_t queue = state.queue;
    RSCFakeConnection *connection = state.connection;
    if (!delegate || !queue || !connection.rscEnabled) return;
    bool busy = false;
    if (output.alwaysDiscardsLateVideoFrames && !atomic_compare_exchange_strong(&state->_inFlight, &busy, true)) {
        if ([delegate respondsToSelector:@selector(captureOutput:didDropSampleBuffer:fromConnection:)]) {
            CMSetAttachment(buffer, kCMSampleBufferAttachmentKey_DroppedFrameReason, kCMSampleBufferDroppedFrameReason_FrameWasLate, kCMAttachmentMode_ShouldNotPropagate);
            CFRetain(buffer);
            dispatch_async(queue, ^{
                [delegate captureOutput:output didDropSampleBuffer:buffer fromConnection:connection];
                CFRelease(buffer);
            });
        }
        return;
    }
    CFRetain(buffer);
    dispatch_async(queue, ^{
        if ([delegate respondsToSelector:@selector(captureOutput:didOutputSampleBuffer:fromConnection:)]) {
            [delegate captureOutput:output didOutputSampleBuffer:buffer fromConnection:connection];
        }
        CFRelease(buffer);
        atomic_store(&state->_inFlight, false);
    });
}

static void AttachLayer(AVCaptureVideoPreviewLayer *layer, AVCaptureSession *session) {
    @synchronized(gLock) {
        RSCFakeConnection *connection = objc_getAssociatedObject(layer, &kLayerKey);
        if (!connection) {
            connection = [RSCFakeConnection rsc_connectionWithAngle:90];
            connection.rscLayer = layer;
            objc_setAssociatedObject(layer, &kLayerKey, connection, OBJC_ASSOCIATION_RETAIN);
        }
        AVCaptureSession *previous = connection.rscSession;
        if (previous && previous != session) [StateOf(previous).layers removeObject:layer];
        connection.rscSession = session;
        if (session) [StateOf(session).layers addObject:layer];
    }
}

static BOOL Supported(AVCaptureOutput *output) {
    if ([output isKindOfClass:AVCaptureMovieFileOutput.class] || [output isKindOfClass:AVCaptureDepthDataOutput.class]) {
        RSCLog(@"%@ is not supported: canAddOutput: returns NO.", NSStringFromClass(output.class));
        return NO;
    }
    return YES;
}

typedef id __attribute__((ns_returns_retained)) (*LayerInit)(__attribute__((ns_consumed)) id, SEL, id);
static LayerInit gLayerInit, gLayerInitNoConnection;

static id __attribute__((ns_returns_retained)) RSCLayerInit(__attribute__((ns_consumed)) id self, SEL _cmd, AVCaptureSession *session) {
    self = gLayerInit(self, _cmd, session);
    if (self) AttachLayer(self, session);
    return self;
}

static id __attribute__((ns_returns_retained)) RSCLayerInitNoConnection(__attribute__((ns_consumed)) id self, SEL _cmd, AVCaptureSession *session) {
    self = gLayerInitNoConnection(self, _cmd, session);
    if (self) AttachLayer(self, session);
    return self;
}

static void SetRunning(AVCaptureSession *session, BOOL running) {
    RSCSessionState *state = StateOf(session);
    @synchronized(gLock) {
        if (state.running == running) return;
    }
    [session willChangeValueForKey:@"running"];
    @synchronized(gLock) {
        state.running = running;
        running ? [gRunning addObject:session] : [gRunning removeObject:session];
    }
    [session didChangeValueForKey:@"running"];
    RSCEngineSessionsChanged();
    if (running && !VideoDevice(session)) RSCLog(@"A session started without a camera input: it delivers no frames.");
    [NSNotificationCenter.defaultCenter postNotificationName:running ? AVCaptureSessionDidStartRunningNotification : AVCaptureSessionDidStopRunningNotification object:session];
}

void RSCInstallSession(void) {
    gLock = [NSObject new];
    gRunning = [NSHashTable weakObjectsHashTable];
    gSessions = [NSHashTable weakObjectsHashTable];
    Class session = AVCaptureSession.class;

    RSCSwizzle(session, @selector(canAddInput:), ^BOOL(AVCaptureSession *self, AVCaptureInput *input) {
        @synchronized(gLock) { return input && ![StateOf(self).inputs containsObject:input]; }
    });
    void (^addInput)(AVCaptureSession *, AVCaptureInput *) = ^(AVCaptureSession *self, AVCaptureInput *input) {
        @synchronized(gLock) {
            if (input && ![StateOf(self).inputs containsObject:input]) [StateOf(self).inputs addObject:input];
        }
        if (input && !([input isKindOfClass:AVCaptureDeviceInput.class] && RSCIsFakeDevice(((AVCaptureDeviceInput *)input).device))) {
            RSCLog(@"%@ is accepted and stays silent.", input);
        }
        RSCEngineSessionsChanged();
    };
    RSCSwizzle(session, @selector(addInput:), addInput);
    RSCSwizzle(session, @selector(addInputWithNoConnections:), addInput);
    RSCSwizzle(session, @selector(removeInput:), ^(AVCaptureSession *self, AVCaptureInput *input) {
        @synchronized(gLock) { [StateOf(self).inputs removeObject:input]; }
        RSCEngineSessionsChanged();
    });
    __block IMP inputs = RSCSwizzle(session, @selector(inputs), ^id(AVCaptureSession *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))inputs)(self, @selector(inputs));
        @synchronized(gLock) { return [StateOf(self).inputs copy]; }
    });
    RSCSwizzle(session, @selector(canAddOutput:), ^BOOL(AVCaptureSession *self, AVCaptureOutput *output) {
        @synchronized(gLock) {
            if (!output || [StateOf(self).outputs containsObject:output]) return NO;
        }
        return Supported(output);
    });
    void (^addOutput)(AVCaptureSession *, AVCaptureOutput *) = ^(AVCaptureSession *self, AVCaptureOutput *output) {
        if (!output || !Supported(output)) return;
        RSCOutputState *state = OutputState(output);
        @synchronized(gLock) {
            if (![StateOf(self).outputs containsObject:output]) [StateOf(self).outputs addObject:output];
            state.session = self;
            state.connection.rscSession = self;
        }
        RSCEngineSessionsChanged();
    };
    RSCSwizzle(session, @selector(addOutput:), addOutput);
    RSCSwizzle(session, @selector(addOutputWithNoConnections:), addOutput);
    RSCSwizzle(session, @selector(removeOutput:), ^(AVCaptureSession *self, AVCaptureOutput *output) {
        RSCOutputState *state = OutputState(output);
        @synchronized(gLock) {
            [StateOf(self).outputs removeObject:output];
            state.session = nil;
            state.connection.rscSession = nil;
        }
        RSCEngineSessionsChanged();
    });
    __block IMP outputs = RSCSwizzle(session, @selector(outputs), ^id(AVCaptureSession *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))outputs)(self, @selector(outputs));
        @synchronized(gLock) { return [StateOf(self).outputs copy]; }
    });
    RSCSwizzle(session, @selector(canAddConnection:), ^BOOL(AVCaptureSession *self, AVCaptureConnection *connection) { return YES; });
    RSCSwizzle(session, @selector(addConnection:), ^(AVCaptureSession *self, AVCaptureConnection *connection) {});
    RSCSwizzle(session, @selector(removeConnection:), ^(AVCaptureSession *self, AVCaptureConnection *connection) {});
    __block IMP sessionConnections = RSCSwizzle(session, @selector(connections), ^id(AVCaptureSession *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))sessionConnections)(self, @selector(connections));
        NSMutableArray *connections = [NSMutableArray array];
        @synchronized(gLock) {
            for (AVCaptureOutput *output in StateOf(self).outputs) {
                RSCFakeConnection *connection = OutputState(output).connection;
                if (connection) [connections addObject:connection];
            }
        }
        return connections;
    });
    RSCSwizzle(session, @selector(startRunning), ^(AVCaptureSession *self) { SetRunning(self, YES); });
    RSCSwizzle(session, @selector(stopRunning), ^(AVCaptureSession *self) { SetRunning(self, NO); });
    RSCSwizzle(session, @selector(isRunning), ^BOOL(AVCaptureSession *self) {
        @synchronized(gLock) { return StateOf(self).running; }
    });
    RSCSwizzle(session, @selector(isInterrupted), ^BOOL(AVCaptureSession *self) { return NO; });
    RSCSwizzle(session, @selector(canSetSessionPreset:), ^BOOL(AVCaptureSession *self, AVCaptureSessionPreset preset) { return YES; });
    RSCSwizzle(session, @selector(sessionPreset), ^id(AVCaptureSession *self) {
        @synchronized(gLock) { return StateOf(self).preset; }
    });
    RSCSwizzle(session, @selector(setSessionPreset:), ^(AVCaptureSession *self, AVCaptureSessionPreset preset) {
        @synchronized(gLock) { StateOf(self).preset = preset; }
    });

    Class output = AVCaptureOutput.class;
    __block IMP outputConnections = RSCSwizzle(output, @selector(connections), ^id(AVCaptureOutput *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))outputConnections)(self, @selector(connections));
        RSCOutputState *state = OutputState(self);
        return state.connection && state.session ? @[state.connection] : @[];
    });
    __block IMP connectionWith = RSCSwizzle(output, @selector(connectionWithMediaType:), ^id(AVCaptureOutput *self, AVMediaType mediaType) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL, AVMediaType))connectionWith)(self, @selector(connectionWithMediaType:), mediaType);
        RSCOutputState *state = OutputState(self);
        return state.connection && state.session && [mediaType isEqualToString:AVMediaTypeVideo] ? state.connection : nil;
    });

    Class video = AVCaptureVideoDataOutput.class;
    __block IMP setDelegate = RSCSwizzle(video, @selector(setSampleBufferDelegate:queue:), ^(AVCaptureVideoDataOutput *self, id delegate, dispatch_queue_t queue) {
        RSCOutputState *state = OutputState(self);
        state.delegate = delegate;
        state.queue = delegate ? (queue ?: dispatch_get_main_queue()) : nil;
        ((void (*)(id, SEL, id, dispatch_queue_t))setDelegate)(self, @selector(setSampleBufferDelegate:queue:), delegate, queue);
    });
    RSCSwizzle(video, @selector(sampleBufferDelegate), ^id(AVCaptureVideoDataOutput *self) { return OutputState(self).delegate; });
    RSCSwizzle(video, @selector(sampleBufferCallbackQueue), ^id(AVCaptureVideoDataOutput *self) { return OutputState(self).queue; });
    NSArray<NSNumber *> *formats = @[@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange), @(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange), @(kCVPixelFormatType_32BGRA)];
    RSCSwizzle(video, @selector(availableVideoPixelFormatTypes), ^id(AVCaptureVideoDataOutput *self) { return formats; });
    RSCSwizzle(video, @selector(availableVideoCVPixelFormatTypes), ^id(AVCaptureVideoDataOutput *self) { return formats; });
    RSCSwizzle(video, @selector(availableVideoCodecTypes), ^id(AVCaptureVideoDataOutput *self) { return @[AVVideoCodecTypeJPEG]; });
    RSCSwizzle(video, @selector(videoSettings), ^id(AVCaptureVideoDataOutput *self) {
        RSCOutputState *state = OutputState(self);
        AVCaptureSession *session = state.session;
        RSCFakeDevice *device = session ? VideoDevice(session) : nil;
        CMVideoDimensions size = device ? RSCBufferDimensions(PresetDimensions(StateOf(session).preset, device.rscDimensions), state.connection.rscAngle) : (CMVideoDimensions){0, 0};
        NSMutableDictionary *settings = [@{(id)kCVPixelBufferPixelFormatTypeKey: @(state.pixelFormat)} mutableCopy];
        if (size.width) {
            settings[(id)kCVPixelBufferWidthKey] = @(size.width);
            settings[(id)kCVPixelBufferHeightKey] = @(size.height);
        }
        return settings;
    });
    RSCSwizzle(video, @selector(setVideoSettings:), ^(AVCaptureVideoDataOutput *self, NSDictionary *settings) {
        NSNumber *format = settings[(id)kCVPixelBufferPixelFormatTypeKey];
        OSType value = format ? format.unsignedIntValue : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        if (![formats containsObject:@(value)]) {
            [NSException raise:NSInvalidArgumentException format:@"-[AVCaptureVideoDataOutput setVideoSettings:] Unsupported pixel format type - use -availableVideoCVPixelFormatTypes (simulator camera)"];
        }
        OutputState(self).pixelFormat = value;
    });
    RSCSwizzle(video, @selector(recommendedVideoSettingsForAssetWriterWithOutputFileType:), ^id(AVCaptureVideoDataOutput *self, AVFileType type) {
        NSDictionary *settings = [self videoSettings];
        return @{AVVideoCodecKey: AVVideoCodecTypeH264, AVVideoWidthKey: settings[(id)kCVPixelBufferWidthKey] ?: @1280, AVVideoHeightKey: settings[(id)kCVPixelBufferHeightKey] ?: @720};
    });

    Class metadata = AVCaptureMetadataOutput.class;
    NSArray *metadataTypes = @[AVMetadataObjectTypeFace, AVMetadataObjectTypeQRCode, AVMetadataObjectTypeEAN13Code, AVMetadataObjectTypeEAN8Code, AVMetadataObjectTypeCode128Code, AVMetadataObjectTypePDF417Code, AVMetadataObjectTypeAztecCode, AVMetadataObjectTypeDataMatrixCode];
    RSCSwizzle(metadata, @selector(availableMetadataObjectTypes), ^id(AVCaptureMetadataOutput *self) { return metadataTypes; });
    RSCSwizzle(metadata, @selector(metadataObjectTypes), ^id(AVCaptureMetadataOutput *self) { return OutputState(self).metadataTypes ?: @[]; });
    RSCSwizzle(metadata, @selector(setMetadataObjectTypes:), ^(AVCaptureMetadataOutput *self, NSArray *types) { OutputState(self).metadataTypes = types; });

    Class layer = AVCaptureVideoPreviewLayer.class;
    Method init = class_getInstanceMethod(layer, @selector(initWithSession:));
    gLayerInit = (LayerInit)method_setImplementation(init, (IMP)RSCLayerInit);
    Method initNoConnection = class_getInstanceMethod(layer, @selector(initWithSessionWithNoConnection:));
    gLayerInitNoConnection = (LayerInit)method_setImplementation(initNoConnection, (IMP)RSCLayerInitNoConnection);
    for (NSString *name in @[@"setSession:", @"setSessionWithNoConnection:"]) {
        SEL selector = NSSelectorFromString(name);
        __block IMP set = RSCSwizzle(layer, selector, ^(AVCaptureVideoPreviewLayer *self, AVCaptureSession *session) {
            ((void (*)(id, SEL, id))set)(self, selector, session);
            AttachLayer(self, session);
        });
    }
    __block IMP layerSession = RSCSwizzle(layer, @selector(session), ^id(AVCaptureVideoPreviewLayer *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))layerSession)(self, @selector(session));
        return ((RSCFakeConnection *)objc_getAssociatedObject(self, &kLayerKey)).rscSession;
    });
    __block IMP layerConnection = RSCSwizzle(layer, @selector(connection), ^id(AVCaptureVideoPreviewLayer *self) {
        if (RSC_FROM_AVFOUNDATION) return ((id (*)(id, SEL))layerConnection)(self, @selector(connection));
        RSCFakeConnection *connection = objc_getAssociatedObject(self, &kLayerKey);
        return connection.rscSession ? connection : nil;
    });
    RSCSwizzle(layer, @selector(isPreviewing), ^BOOL(AVCaptureVideoPreviewLayer *self) {
        AVCaptureSession *session = ((RSCFakeConnection *)objc_getAssociatedObject(self, &kLayerKey)).rscSession;
        return session.isRunning;
    });
}
