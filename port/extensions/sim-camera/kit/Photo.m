// AVCapturePhotoOutput: a capture delivers the frame the camera shows now as a JPEG photo, through the delegate
// callbacks in the order AVFoundation makes them. The photo's pixels are turned as the photo connection asks, and its
// orientation tag is always up.
#import "SimCamera.h"
#import <ImageIO/ImageIO.h>

@interface RSCResolvedSettings : AVCaptureResolvedPhotoSettings
@end

@implementation RSCResolvedSettings {
    @public int64_t _uniqueID;
    CMVideoDimensions _dimensions;
}
- (int64_t)uniqueID { return _uniqueID; }
- (CMVideoDimensions)photoDimensions { return _dimensions; }
- (CMVideoDimensions)rawPhotoDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)previewDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)embeddedThumbnailDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)rawEmbeddedThumbnailDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)portraitEffectsMatteDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)livePhotoMovieDimensions { return (CMVideoDimensions){0, 0}; }
- (CMVideoDimensions)deferredPhotoProxyDimensions { return (CMVideoDimensions){0, 0}; }
- (BOOL)isFlashEnabled { return NO; }
- (BOOL)isRedEyeReductionEnabled { return NO; }
- (BOOL)isStillImageStabilizationEnabled { return NO; }
- (BOOL)isVirtualDeviceFusionEnabled { return NO; }
- (BOOL)isDualCameraFusionEnabled { return NO; }
- (BOOL)isContentAwareDistortionCorrectionEnabled { return NO; }
- (BOOL)isFastCapturePrioritizationEnabled { return NO; }
- (NSUInteger)expectedPhotoCount { return 1; }
- (CMTimeRange)photoProcessingTimeRange { return CMTimeRangeMake(kCMTimeZero, kCMTimeZero); }
@end

@interface RSCPhoto : AVCapturePhoto
@end

@implementation RSCPhoto {
    @public NSData *_data;
    CVPixelBufferRef _pixelBuffer;
    RSCResolvedSettings *_settings;
    CMTime _timestamp;
    CMVideoDimensions _dimensions;
}
- (void)dealloc {
    if (_pixelBuffer) CVPixelBufferRelease(_pixelBuffer);
}
- (CMTime)timestamp { return _timestamp; }
- (BOOL)isRawPhoto { return NO; }
- (CVPixelBufferRef)pixelBuffer { return _pixelBuffer; }
- (CVPixelBufferRef)previewPixelBuffer { return NULL; }
- (NSDictionary *)embeddedThumbnailPhotoFormat { return nil; }
- (AVDepthData *)depthData { return nil; }
- (AVPortraitEffectsMatte *)portraitEffectsMatte { return nil; }
- (AVSemanticSegmentationMatte *)semanticSegmentationMatteForType:(AVSemanticSegmentationMatteType)type { return nil; }
- (NSDictionary<NSString *, id> *)metadata {
    return @{(id)kCGImagePropertyOrientation: @1, (id)kCGImagePropertyPixelWidth: @(_dimensions.width), (id)kCGImagePropertyPixelHeight: @(_dimensions.height)};
}
- (AVCameraCalibrationData *)cameraCalibrationData { return nil; }
- (AVCaptureResolvedPhotoSettings *)resolvedSettings { return _settings; }
- (NSInteger)photoCount { return 1; }
- (AVCaptureDeviceType)sourceDeviceType { return AVCaptureDeviceTypeBuiltInWideAngleCamera; }
- (NSData *)fileDataRepresentation { return _data; }
- (NSData *)fileDataRepresentationWithCustomizer:(id<AVCapturePhotoFileDataRepresentationCustomizer>)customizer { return _data; }
- (CGImageRef)CGImageRepresentation {
    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)_data, NULL);
    CGImageRef image = source ? CGImageSourceCreateImageAtIndex(source, 0, NULL) : NULL;
    if (source) CFRelease(source);
    return image ? (CGImageRef)CFAutorelease(image) : NULL;
}
- (CGImageRef)previewCGImageRepresentation { return NULL; }
- (AVCaptureBracketedStillImageSettings *)bracketSettings { return nil; }
- (NSInteger)sequenceCount { return 1; }
- (AVCaptureLensStabilizationStatus)lensStabilizationStatus { return AVCaptureLensStabilizationStatusUnsupported; }
@end

static dispatch_queue_t gPhotoQueue;

static void Capture(AVCapturePhotoOutput *output, AVCapturePhotoSettings *settings, id<AVCapturePhotoCaptureDelegate> delegate) {
    AVCaptureSession *session = RSCSessionOf(output);
    RSCFakeConnection *connection = RSCConnectionOf(output);
    CIImage *current = RSCCurrentImage();
    RSCRunningSession *running = nil;
    for (RSCRunningSession *item in RSCRunningSessions()) {
        if (item.session == session) running = item;
    }
    if (!running || !current || !connection.rscEnabled) {
        [NSException raise:NSInvalidArgumentException format:@"-[AVCapturePhotoOutput capturePhotoWithSettings:delegate:] No active and enabled video connection (simulator camera)"];
    }
    CMVideoDimensions size = RSCBufferDimensions(running.dimensions, connection.rscAngle);
    BOOL mirrored = connection.isVideoMirrored;
    CGFloat angle = connection.rscAngle;
    int64_t uniqueID = settings.uniqueID;
    NSNumber *pixelFormat = settings.format[(id)kCVPixelBufferPixelFormatTypeKey];
    CMTime timestamp = CMClockGetTime(CMClockGetHostTimeClock());
    dispatch_async(gPhotoQueue, ^{
        @autoreleasepool {
            CIImage *image = RSCOriented(current, angle, mirrored, size);
            RSCResolvedSettings *resolved = [RSCResolvedSettings alloc];
            resolved->_uniqueID = uniqueID;
            resolved->_dimensions = size;

            RSCPhoto *photo = [RSCPhoto alloc];
            photo->_settings = resolved;
            photo->_timestamp = timestamp;
            photo->_dimensions = size;
            if (pixelFormat) {
                photo->_pixelBuffer = RSCRender(image, pixelFormat.unsignedIntValue, size);
            } else {
                CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
                photo->_data = [RSCContext() JPEGRepresentationOfImage:image colorSpace:space options:@{}];
                CGColorSpaceRelease(space);
            }

            if ([delegate respondsToSelector:@selector(captureOutput:willBeginCaptureForResolvedSettings:)]) [delegate captureOutput:output willBeginCaptureForResolvedSettings:resolved];
            if ([delegate respondsToSelector:@selector(captureOutput:willCapturePhotoForResolvedSettings:)]) [delegate captureOutput:output willCapturePhotoForResolvedSettings:resolved];
            if ([delegate respondsToSelector:@selector(captureOutput:didCapturePhotoForResolvedSettings:)]) [delegate captureOutput:output didCapturePhotoForResolvedSettings:resolved];
            if ([delegate respondsToSelector:@selector(captureOutput:didFinishProcessingPhoto:error:)]) [delegate captureOutput:output didFinishProcessingPhoto:photo error:nil];
            if ([delegate respondsToSelector:@selector(captureOutput:didFinishCaptureForResolvedSettings:error:)]) [delegate captureOutput:output didFinishCaptureForResolvedSettings:resolved error:nil];
        }
    });
}

void RSCInstallPhoto(void) {
    gPhotoQueue = dispatch_queue_create("dev.rscode.simcamera.photo", DISPATCH_QUEUE_SERIAL);
    Class photo = AVCapturePhotoOutput.class;
    RSCSwizzle(photo, @selector(capturePhotoWithSettings:delegate:), ^(AVCapturePhotoOutput *self, AVCapturePhotoSettings *settings, id<AVCapturePhotoCaptureDelegate> delegate) {
        Capture(self, settings, delegate);
    });
    NSArray *codecs = @[AVVideoCodecTypeJPEG];
    RSCSwizzle(photo, @selector(availablePhotoCodecTypes), ^id(id self) { return codecs; });
    RSCSwizzle(photo, @selector(availablePhotoFileTypes), ^id(id self) { return @[AVFileTypeJPEG]; });
    NSArray *pixelFormats = @[@(kCVPixelFormatType_32BGRA), @(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange), @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)];
    RSCSwizzle(photo, @selector(availablePhotoPixelFormatTypes), ^id(id self) { return pixelFormats; });
    RSCSwizzle(photo, @selector(supportedFlashModes), ^id(id self) { return @[@(AVCaptureFlashModeOff)]; });
    RSCSwizzle(photo, @selector(isLivePhotoCaptureSupported), ^BOOL(id self) { return NO; });
    RSCSwizzle(photo, @selector(isDepthDataDeliverySupported), ^BOOL(id self) { return NO; });
    RSCSwizzle(photo, @selector(isPortraitEffectsMatteDeliverySupported), ^BOOL(id self) { return NO; });
    // Setters AVFoundation checks against a camera it does not have: the values are kept and read back.
    static const char kHighResolution, kQuality, kMaxDimensions;
    RSCSwizzle(photo, @selector(isHighResolutionCaptureEnabled), ^BOOL(id self) { return [objc_getAssociatedObject(self, &kHighResolution) boolValue]; });
    RSCSwizzle(photo, @selector(setHighResolutionCaptureEnabled:), ^(id self, BOOL value) { objc_setAssociatedObject(self, &kHighResolution, @(value), OBJC_ASSOCIATION_RETAIN); });
    RSCSwizzle(photo, @selector(maxPhotoQualityPrioritization), ^AVCapturePhotoQualityPrioritization(id self) {
        NSNumber *value = objc_getAssociatedObject(self, &kQuality);
        return value ? value.integerValue : AVCapturePhotoQualityPrioritizationBalanced;
    });
    RSCSwizzle(photo, @selector(setMaxPhotoQualityPrioritization:), ^(id self, AVCapturePhotoQualityPrioritization value) { objc_setAssociatedObject(self, &kQuality, @(value), OBJC_ASSOCIATION_RETAIN); });
    RSCSwizzle(photo, @selector(maxPhotoDimensions), ^CMVideoDimensions(id self) {
        CMVideoDimensions dimensions = {0, 0};
        [(NSValue *)objc_getAssociatedObject(self, &kMaxDimensions) getValue:&dimensions size:sizeof(dimensions)];
        return dimensions;
    });
    RSCSwizzle(photo, @selector(setMaxPhotoDimensions:), ^(id self, CMVideoDimensions value) { objc_setAssociatedObject(self, &kMaxDimensions, [NSValue valueWithBytes:&value objCType:@encode(CMVideoDimensions)], OBJC_ASSOCIATION_RETAIN); });
}
