// The fake cameras: a back and a front wide-angle camera, their formats, their inputs, and the class methods apps use
// to find them and to ask for camera access. The objects are subclasses made with +alloc and no framework initializer,
// so `is AVCaptureDevice` holds; a method not overridden here reaches AVFoundation with empty state.
#import "SimCamera.h"

@interface RSCFrameRateRange : AVFrameRateRange
@end

@implementation RSCFrameRateRange {
    @public double _min, _max;
}
- (Float64)minFrameRate { return _min; }
- (Float64)maxFrameRate { return _max; }
- (CMTime)minFrameDuration { return CMTimeMake(1000, (int32_t)(_max * 1000)); }
- (CMTime)maxFrameDuration { return CMTimeMake(1000, (int32_t)(_min * 1000)); }
- (NSString *)description { return [NSString stringWithFormat:@"<RSCFrameRateRange %.0f-%.0f>", _min, _max]; }
@end

@interface RSCFormat : AVCaptureDeviceFormat
@end

@implementation RSCFormat {
    @public CMVideoDimensions _dimensions;
    CMVideoFormatDescriptionRef _description;
    NSArray *_ranges;
}
+ (instancetype)rsc_formatWithDimensions:(CMVideoDimensions)dimensions {
    RSCFormat *format = [self alloc];
    format->_dimensions = dimensions;
    CMVideoFormatDescriptionCreate(kCFAllocatorDefault, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, dimensions.width, dimensions.height, NULL, &format->_description);
    RSCFrameRateRange *range = [RSCFrameRateRange alloc];
    range->_min = 1;
    range->_max = 60;
    RSCKeep(range);
    format->_ranges = @[range];
    RSCKeep(format);
    return format;
}
- (AVMediaType)mediaType { return AVMediaTypeVideo; }
- (CMFormatDescriptionRef)formatDescription { return _description; }
- (NSArray<AVFrameRateRange *> *)videoSupportedFrameRateRanges { return _ranges; }
- (float)videoFieldOfView { return 69.4f; }
- (BOOL)isVideoBinned { return NO; }
- (BOOL)isVideoStabilizationModeSupported:(AVCaptureVideoStabilizationMode)mode { return mode == AVCaptureVideoStabilizationModeOff; }
- (CGFloat)videoMaxZoomFactor { return 16; }
- (CGFloat)videoZoomFactorUpscaleThreshold { return 1; }
- (CMTime)minExposureDuration { return CMTimeMake(1, 100000); }
- (CMTime)maxExposureDuration { return CMTimeMake(1, 3); }
- (float)minISO { return 25; }
- (float)maxISO { return 2000; }
- (BOOL)isVideoHDRSupported { return NO; }
- (CMVideoDimensions)highResolutionStillImageDimensions { return _dimensions; }
- (NSArray<NSValue *> *)supportedMaxPhotoDimensions { return @[[NSValue valueWithCMVideoDimensions:_dimensions]]; }
- (NSArray<NSNumber *> *)supportedColorSpaces { return @[@(AVCaptureColorSpace_sRGB)]; }
- (AVCaptureAutoFocusSystem)autoFocusSystem { return AVCaptureAutoFocusSystemContrastDetection; }
- (BOOL)isMultiCamSupported { return NO; }
- (BOOL)isHighestPhotoQualitySupported { return NO; }
- (NSArray<AVCaptureDeviceFormat *> *)supportedDepthDataFormats { return @[]; }
- (NSString *)description { return [NSString stringWithFormat:@"<RSCFormat '420v' %dx%d, 1-60 fps>", _dimensions.width, _dimensions.height]; }
@end

@implementation RSCFakeDevice {
    @public AVCaptureDevicePosition _position;
    NSArray<RSCFormat *> *_formats;
    RSCFormat *_activeFormat;
    CMTime _minDuration, _maxDuration;
    BOOL _durationSet;
    AVCaptureFocusMode _focusMode;
    AVCaptureExposureMode _exposureMode;
    AVCaptureWhiteBalanceMode _whiteBalanceMode;
    AVCaptureTorchMode _torchMode;
    AVCaptureFlashMode _flashMode;
    CGFloat _zoom;
    CGPoint _focusPoint, _exposurePoint;
    float _bias, _lens, _iso;
    CMTime _exposureDuration;
    BOOL _subjectArea, _hdr, _autoHdr, _lowLightBoost;
    AVCaptureColorSpace _colorSpace;
}

+ (instancetype)rsc_deviceWithPosition:(AVCaptureDevicePosition)position formats:(NSArray<RSCFormat *> *)formats active:(RSCFormat *)active {
    RSCFakeDevice *device = [self alloc];
    device->_position = position;
    device->_formats = formats;
    device->_activeFormat = active;
    device->_focusMode = AVCaptureFocusModeContinuousAutoFocus;
    device->_exposureMode = AVCaptureExposureModeContinuousAutoExposure;
    device->_whiteBalanceMode = AVCaptureWhiteBalanceModeContinuousAutoWhiteBalance;
    device->_zoom = 1;
    device->_focusPoint = device->_exposurePoint = CGPointMake(0.5, 0.5);
    device->_lens = 0.5f;
    device->_iso = 100;
    device->_exposureDuration = CMTimeMake(1, 60);
    device->_autoHdr = YES;
    device->_colorSpace = AVCaptureColorSpace_sRGB;
    RSCKeep(device);
    return device;
}

- (CMVideoDimensions)rscDimensions { return _activeFormat->_dimensions; }
- (BOOL)rscFrameDurationSet { return _durationSet; }

- (NSString *)uniqueID { return _position == AVCaptureDevicePositionFront ? @"dev.rscode.simcamera.front" : @"dev.rscode.simcamera.back"; }
- (NSString *)modelID { return @"dev.rscode.simcamera"; }
- (NSString *)localizedName { return _position == AVCaptureDevicePositionFront ? @"Front Camera" : @"Back Camera"; }
- (NSString *)manufacturer { return @"Apple Inc."; }
- (AVCaptureDevicePosition)position { return _position; }
- (AVCaptureDeviceType)deviceType { return AVCaptureDeviceTypeBuiltInWideAngleCamera; }
- (BOOL)hasMediaType:(AVMediaType)mediaType { return [mediaType isEqualToString:AVMediaTypeVideo]; }
- (BOOL)supportsAVCaptureSessionPreset:(AVCaptureSessionPreset)preset { return YES; }
- (BOOL)isConnected { return YES; }
- (BOOL)isSuspended { return NO; }
- (BOOL)isVirtualDevice { return NO; }
- (NSArray<AVCaptureDevice *> *)constituentDevices { return @[]; }
- (NSString *)description { return [NSString stringWithFormat:@"<RSCFakeDevice %@ (simulator camera)>", self.localizedName]; }

- (BOOL)lockForConfiguration:(NSError **)outError { return YES; }
- (void)unlockForConfiguration {}

- (NSArray<AVCaptureDeviceFormat *> *)formats { return _formats; }
- (AVCaptureDeviceFormat *)activeFormat { return _activeFormat; }
- (void)setActiveFormat:(AVCaptureDeviceFormat *)format {
    if (![format isKindOfClass:RSCFormat.class] || ![_formats containsObject:(RSCFormat *)format]) {
        [NSException raise:NSInvalidArgumentException format:@"Unsupported format %@", format];
    }
    _activeFormat = (RSCFormat *)format;
    RSCActiveFormatChanged(self);
}
- (CMTime)activeVideoMinFrameDuration { return _durationSet ? _minDuration : CMTimeMake(1, 30); }
- (void)setActiveVideoMinFrameDuration:(CMTime)duration {
    _durationSet = CMTIME_IS_VALID(duration);
    _minDuration = duration;
}
- (CMTime)activeVideoMaxFrameDuration { return CMTIME_IS_VALID(_maxDuration) && _durationSet ? _maxDuration : CMTimeMake(1, 30); }
- (void)setActiveVideoMaxFrameDuration:(CMTime)duration { _maxDuration = duration; }

- (BOOL)isFocusModeSupported:(AVCaptureFocusMode)mode { return YES; }
- (AVCaptureFocusMode)focusMode { return _focusMode; }
- (void)setFocusMode:(AVCaptureFocusMode)mode { _focusMode = mode; }
- (BOOL)isFocusPointOfInterestSupported { return YES; }
- (CGPoint)focusPointOfInterest { return _focusPoint; }
- (void)setFocusPointOfInterest:(CGPoint)point { _focusPoint = point; }
- (BOOL)isAdjustingFocus { return NO; }
- (BOOL)isAutoFocusRangeRestrictionSupported { return NO; }
- (BOOL)isSmoothAutoFocusSupported { return NO; }
- (BOOL)isLockingFocusWithCustomLensPositionSupported { return YES; }
- (float)lensPosition { return _lens; }
- (void)setFocusModeLockedWithLensPosition:(float)position completionHandler:(void (^)(CMTime))handler {
    _lens = position == AVCaptureLensPositionCurrent ? _lens : position;
    _focusMode = AVCaptureFocusModeLocked;
    if (handler) dispatch_async(dispatch_get_main_queue(), ^{ handler(CMClockGetTime(CMClockGetHostTimeClock())); });
}
- (float)lensAperture { return 1.8f; }

- (BOOL)isExposureModeSupported:(AVCaptureExposureMode)mode { return YES; }
- (AVCaptureExposureMode)exposureMode { return _exposureMode; }
- (void)setExposureMode:(AVCaptureExposureMode)mode { _exposureMode = mode; }
- (BOOL)isExposurePointOfInterestSupported { return YES; }
- (CGPoint)exposurePointOfInterest { return _exposurePoint; }
- (void)setExposurePointOfInterest:(CGPoint)point { _exposurePoint = point; }
- (BOOL)isAdjustingExposure { return NO; }
- (CMTime)exposureDuration { return _exposureDuration; }
- (float)ISO { return _iso; }
- (void)setExposureModeCustomWithDuration:(CMTime)duration ISO:(float)ISO completionHandler:(void (^)(CMTime))handler {
    if (CMTIME_IS_VALID(duration) && CMTimeCompare(duration, AVCaptureExposureDurationCurrent) != 0) _exposureDuration = duration;
    if (ISO != AVCaptureISOCurrent) _iso = ISO;
    _exposureMode = AVCaptureExposureModeCustom;
    if (handler) dispatch_async(dispatch_get_main_queue(), ^{ handler(CMClockGetTime(CMClockGetHostTimeClock())); });
}
- (float)exposureTargetBias { return _bias; }
- (float)minExposureTargetBias { return -8; }
- (float)maxExposureTargetBias { return 8; }
- (float)exposureTargetOffset { return 0; }
- (void)setExposureTargetBias:(float)bias completionHandler:(void (^)(CMTime))handler {
    _bias = bias;
    if (handler) dispatch_async(dispatch_get_main_queue(), ^{ handler(CMClockGetTime(CMClockGetHostTimeClock())); });
}

- (BOOL)isWhiteBalanceModeSupported:(AVCaptureWhiteBalanceMode)mode { return YES; }
- (AVCaptureWhiteBalanceMode)whiteBalanceMode { return _whiteBalanceMode; }
- (void)setWhiteBalanceMode:(AVCaptureWhiteBalanceMode)mode { _whiteBalanceMode = mode; }
- (BOOL)isAdjustingWhiteBalance { return NO; }
- (BOOL)isLockingWhiteBalanceWithCustomDeviceGainsSupported { return YES; }
- (AVCaptureWhiteBalanceGains)deviceWhiteBalanceGains { return (AVCaptureWhiteBalanceGains){1, 1, 1}; }
- (AVCaptureWhiteBalanceGains)grayWorldDeviceWhiteBalanceGains { return (AVCaptureWhiteBalanceGains){1, 1, 1}; }
- (float)maxWhiteBalanceGain { return 4; }
- (void)setWhiteBalanceModeLockedWithDeviceWhiteBalanceGains:(AVCaptureWhiteBalanceGains)gains completionHandler:(void (^)(CMTime))handler {
    _whiteBalanceMode = AVCaptureWhiteBalanceModeLocked;
    if (handler) dispatch_async(dispatch_get_main_queue(), ^{ handler(CMClockGetTime(CMClockGetHostTimeClock())); });
}

- (BOOL)hasTorch { return NO; }
- (BOOL)isTorchAvailable { return NO; }
- (BOOL)isTorchActive { return NO; }
- (float)torchLevel { return 0; }
- (BOOL)isTorchModeSupported:(AVCaptureTorchMode)mode { return mode == AVCaptureTorchModeOff; }
- (AVCaptureTorchMode)torchMode { return _torchMode; }
- (void)setTorchMode:(AVCaptureTorchMode)mode {}
- (BOOL)hasFlash { return NO; }
- (BOOL)isFlashAvailable { return NO; }

- (CGFloat)videoZoomFactor { return _zoom; }
- (void)setVideoZoomFactor:(CGFloat)factor { _zoom = MAX(1, MIN(factor, 16)); }
- (CGFloat)minAvailableVideoZoomFactor { return 1; }
- (CGFloat)maxAvailableVideoZoomFactor { return 16; }
- (void)rampToVideoZoomFactor:(CGFloat)factor withRate:(float)rate { self.videoZoomFactor = factor; }
- (void)cancelVideoZoomRamp {}
- (BOOL)isRampingVideoZoom { return NO; }
- (NSArray<NSNumber *> *)virtualDeviceSwitchOverVideoZoomFactors { return @[]; }

- (BOOL)isSubjectAreaChangeMonitoringEnabled { return _subjectArea; }
- (void)setSubjectAreaChangeMonitoringEnabled:(BOOL)enabled { _subjectArea = enabled; }
- (BOOL)isLowLightBoostSupported { return NO; }
- (BOOL)isLowLightBoostEnabled { return NO; }
- (BOOL)automaticallyEnablesLowLightBoostWhenAvailable { return _lowLightBoost; }
- (void)setAutomaticallyEnablesLowLightBoostWhenAvailable:(BOOL)enabled { _lowLightBoost = enabled; }
- (BOOL)isVideoHDREnabled { return _hdr; }
- (void)setVideoHDREnabled:(BOOL)enabled { _hdr = enabled; }
- (BOOL)automaticallyAdjustsVideoHDREnabled { return _autoHdr; }
- (void)setAutomaticallyAdjustsVideoHDREnabled:(BOOL)enabled { _autoHdr = enabled; }
- (AVCaptureColorSpace)activeColorSpace { return _colorSpace; }
- (void)setActiveColorSpace:(AVCaptureColorSpace)space { _colorSpace = space; }
- (BOOL)isGeometricDistortionCorrectionSupported { return NO; }
- (BOOL)isGeometricDistortionCorrectionEnabled { return NO; }
- (void)setGeometricDistortionCorrectionEnabled:(BOOL)enabled {}
- (AVCaptureDeviceFormat *)activeDepthDataFormat { return nil; }
- (BOOL)isCenterStageActive { return NO; }
- (BOOL)isPortraitEffectActive { return NO; }
@end

@interface RSCFakeInput : AVCaptureDeviceInput
@end

@implementation RSCFakeInput {
    @public RSCFakeDevice *_device;
}
- (AVCaptureDevice *)device { return _device; }
- (NSArray<AVCaptureInputPort *> *)ports { return @[]; }
- (BOOL)unifiedAutoExposureDefaultsEnabled { return YES; }
- (void)setUnifiedAutoExposureDefaultsEnabled:(BOOL)enabled {}
- (CMTime)videoMinFrameDurationOverride { return kCMTimeInvalid; }
- (void)setVideoMinFrameDurationOverride:(CMTime)duration {}
- (NSString *)description { return [NSString stringWithFormat:@"<RSCFakeInput %@>", _device.localizedName]; }
@end

static RSCFakeDevice *gBack, *gFront;
static RSCFakeInput *gBackInput, *gFrontInput;

BOOL RSCIsFakeDevice(id device) {
    return device && (device == gBack || device == gFront);
}

AVCaptureDevice *RSCDeviceFor(AVCaptureDevicePosition position) {
    return position == AVCaptureDevicePositionFront ? gFront : gBack;
}

static RSCFakeInput *InputFor(id device) {
    return device == gFront ? gFrontInput : gBackInput;
}

static NSArray<AVCaptureDevice *> *Matching(NSArray<AVCaptureDeviceType> *_Nullable types, AVMediaType _Nullable mediaType, AVCaptureDevicePosition position) {
    if (mediaType && ![mediaType isEqualToString:AVMediaTypeVideo]) {
        return nil;
    }
    if (types && ![types containsObject:AVCaptureDeviceTypeBuiltInWideAngleCamera]) {
        return @[];
    }
    NSMutableArray *devices = [NSMutableArray array];
    for (RSCFakeDevice *device in @[gBack, gFront]) {
        if (position == AVCaptureDevicePositionUnspecified || device.position == position) {
            [devices addObject:device];
        }
    }
    return devices;
}

static RSCFormat *FormatOf(CMVideoDimensions dimensions) {
    return [RSCFormat rsc_formatWithDimensions:dimensions];
}

typedef id __attribute__((ns_returns_retained)) (*InputInit)(__attribute__((ns_consumed)) id, SEL, id, NSError **);
static InputInit gInputInit;

// alloc/init of an AVCaptureDeviceInput for a fake device returns the device's one input; the placeholder from alloc is
// kept, since its own dealloc expects an initialized input.
static id __attribute__((ns_returns_retained)) RSCInputInit(__attribute__((ns_consumed)) id self, SEL _cmd, AVCaptureDevice *device, NSError **error) {
    if (RSCIsFakeDevice(device)) {
        RSCKeep(self);
        return InputFor(device);
    }
    return gInputInit(self, _cmd, device, error);
}

static const char *kDiscoveryKey = "rsc.discovery";

void RSCInstallDevices(CMVideoDimensions native) {
    NSMutableArray<RSCFormat *> *formats = [NSMutableArray array];
    RSCFormat *active = FormatOf(native);
    CMVideoDimensions common[] = {{640, 480}, {1280, 720}, {1920, 1080}};
    BOOL added = NO;
    for (size_t index = 0; index < sizeof(common) / sizeof(common[0]); index++) {
        if (!added && (int64_t)native.width * native.height <= (int64_t)common[index].width * common[index].height) {
            [formats addObject:active];
            added = YES;
        }
        if (common[index].width != native.width || common[index].height != native.height) {
            [formats addObject:FormatOf(common[index])];
        }
    }
    if (!added) {
        [formats addObject:active];
    }
    gBack = [RSCFakeDevice rsc_deviceWithPosition:AVCaptureDevicePositionBack formats:formats active:active];
    NSMutableArray<RSCFormat *> *frontFormats = [NSMutableArray array];
    RSCFormat *frontActive;
    for (RSCFormat *format in formats) {
        RSCFormat *copy = FormatOf(format->_dimensions);
        [frontFormats addObject:copy];
        if (format == active) frontActive = copy;
    }
    gFront = [RSCFakeDevice rsc_deviceWithPosition:AVCaptureDevicePositionFront formats:frontFormats active:frontActive];
    gBackInput = [RSCFakeInput alloc];
    gBackInput->_device = gBack;
    gFrontInput = [RSCFakeInput alloc];
    gFrontInput->_device = gFront;
    RSCKeep(gBackInput);
    RSCKeep(gFrontInput);

    Class deviceClass = AVCaptureDevice.class;
    __block IMP defaultForMedia = RSCSwizzleClass(deviceClass, @selector(defaultDeviceWithMediaType:), ^id(Class cls, AVMediaType mediaType) {
        if ([mediaType isEqualToString:AVMediaTypeVideo] && !RSC_FROM_AVFOUNDATION) return gBack;
        return ((id (*)(Class, SEL, AVMediaType))defaultForMedia)(cls, @selector(defaultDeviceWithMediaType:), mediaType);
    });
    __block IMP defaultForType = RSCSwizzleClass(deviceClass, @selector(defaultDeviceWithDeviceType:mediaType:position:), ^id(Class cls, AVCaptureDeviceType type, AVMediaType mediaType, AVCaptureDevicePosition position) {
        NSArray *found = RSC_FROM_AVFOUNDATION ? nil : Matching(@[type], mediaType, position);
        if (!found) {
            return ((id (*)(Class, SEL, AVCaptureDeviceType, AVMediaType, AVCaptureDevicePosition))defaultForType)(cls, @selector(defaultDeviceWithDeviceType:mediaType:position:), type, mediaType, position);
        }
        return found.firstObject;
    });
    __block IMP withID = RSCSwizzleClass(deviceClass, @selector(deviceWithUniqueID:), ^id(Class cls, NSString *uniqueID) {
        for (RSCFakeDevice *device in RSC_FROM_AVFOUNDATION ? @[] : @[gBack, gFront]) {
            if ([device.uniqueID isEqualToString:uniqueID]) return device;
        }
        return ((id (*)(Class, SEL, NSString *))withID)(cls, @selector(deviceWithUniqueID:), uniqueID);
    });
    SEL devicesSelector = NSSelectorFromString(@"devices");
    __block IMP devices = RSCSwizzleClass(deviceClass, devicesSelector, ^id(Class cls) {
        NSArray *real = ((id (*)(Class, SEL))devices)(cls, devicesSelector) ?: @[];
        if (RSC_FROM_AVFOUNDATION) return real;
        return [@[gBack, gFront] arrayByAddingObjectsFromArray:real];
    });
    SEL devicesWithMediaSelector = NSSelectorFromString(@"devicesWithMediaType:");
    __block IMP devicesWithMedia = RSCSwizzleClass(deviceClass, devicesWithMediaSelector, ^id(Class cls, AVMediaType mediaType) {
        if ([mediaType isEqualToString:AVMediaTypeVideo] && !RSC_FROM_AVFOUNDATION) return @[gBack, gFront];
        return ((id (*)(Class, SEL, AVMediaType))devicesWithMedia)(cls, devicesWithMediaSelector, mediaType);
    });
    __block IMP status = RSCSwizzleClass(deviceClass, @selector(authorizationStatusForMediaType:), ^AVAuthorizationStatus(Class cls, AVMediaType mediaType) {
        if ([mediaType isEqualToString:AVMediaTypeVideo]) return AVAuthorizationStatusAuthorized;
        return ((AVAuthorizationStatus (*)(Class, SEL, AVMediaType))status)(cls, @selector(authorizationStatusForMediaType:), mediaType);
    });
    __block IMP request = RSCSwizzleClass(deviceClass, @selector(requestAccessForMediaType:completionHandler:), ^(Class cls, AVMediaType mediaType, void (^handler)(BOOL)) {
        if ([mediaType isEqualToString:AVMediaTypeVideo]) {
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ handler(YES); });
            return;
        }
        ((void (*)(Class, SEL, AVMediaType, void (^)(BOOL)))request)(cls, @selector(requestAccessForMediaType:completionHandler:), mediaType, handler);
    });
    for (NSString *name in @[@"systemPreferredCamera", @"userPreferredCamera"]) {
        SEL selector = NSSelectorFromString(name);
        __block IMP preferred = RSCSwizzleClass(deviceClass, selector, ^id(Class cls) {
            return RSC_FROM_AVFOUNDATION ? ((id (*)(Class, SEL))preferred)(cls, selector) : gBack;
        });
    }

    Class discovery = AVCaptureDeviceDiscoverySession.class;
    SEL make = @selector(discoverySessionWithDeviceTypes:mediaType:position:);
    __block IMP discover = RSCSwizzleClass(discovery, make, ^id(Class cls, NSArray<AVCaptureDeviceType> *types, AVMediaType mediaType, AVCaptureDevicePosition position) {
        id session = ((id (*)(Class, SEL, NSArray *, AVMediaType, AVCaptureDevicePosition))discover)(cls, make, types, mediaType, position);
        NSArray *found = RSC_FROM_AVFOUNDATION ? nil : Matching(types, mediaType, position);
        if (session && found) objc_setAssociatedObject(session, kDiscoveryKey, found, OBJC_ASSOCIATION_RETAIN);
        return session;
    });
    __block IMP discovered = RSCSwizzle(discovery, @selector(devices), ^id(id session) {
        return objc_getAssociatedObject(session, kDiscoveryKey) ?: ((id (*)(id, SEL))discovered)(session, @selector(devices));
    });
    RSCSwizzle(discovery, @selector(supportedMultiCamDeviceSets), ^id(id session) { return @[]; });

    Method init = class_getInstanceMethod(AVCaptureDeviceInput.class, @selector(initWithDevice:error:));
    gInputInit = (InputInit)method_setImplementation(init, (IMP)RSCInputInit);
    __block IMP factory = RSCSwizzleClass(AVCaptureDeviceInput.class, @selector(deviceInputWithDevice:error:), ^id(Class cls, AVCaptureDevice *device, NSError **error) {
        if (RSCIsFakeDevice(device)) return InputFor(device);
        return ((id (*)(Class, SEL, AVCaptureDevice *, NSError **))factory)(cls, @selector(deviceInputWithDevice:error:), device, error);
    });
}
