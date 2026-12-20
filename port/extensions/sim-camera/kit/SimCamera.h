// The simulator camera: what the files of the kit share. Built for the iOS Simulator only (kit-build.js).
#import <AVFoundation/AVFoundation.h>
#import <CoreImage/CoreImage.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

#if !TARGET_OS_SIMULATOR
#error The simulator camera is only for the iOS Simulator.
#endif

NS_ASSUME_NONNULL_BEGIN

void RSCLog(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);

// Replaces an instance (or class) method with a block whose first argument is self; returns the previous IMP. A method
// the class only inherits is added to it, so the superclass keeps its own.
IMP _Nullable RSCSwizzle(Class cls, SEL sel, id block);
IMP _Nullable RSCSwizzleClass(Class cls, SEL sel, id block);
// Objects made without their framework initializer are never released: their dealloc expects state they lack.
void RSCKeep(id object);
// AVFoundation calls some of the replaced methods itself (a new AVCapturePhotoOutput reads the default camera's format);
// it gets its own answer, since a fake object has none of the private state it reads next. A replacement block is
// reached by a tail call, so its return address is its caller's.
BOOL RSCCalledByAVFoundation(const void *returnAddress);
#define RSC_FROM_AVFOUNDATION RSCCalledByAVFoundation(__builtin_return_address(0))

// What the camera plays, from the environment and then the control file.
typedef struct {
    double fps;      // 0: the video's own rate (or the app's activeVideoMinFrameDuration)
    BOOL loop;
    BOOL mirror;
    int rotation;    // clockwise degrees applied to the video before anything else: 0, 90, 180, 270
    BOOL paused;
} RSCSettings;

// Devices.m
@interface RSCFakeDevice : AVCaptureDevice
@property(nonatomic, readonly) CMVideoDimensions rscDimensions; // the active format's, landscape
@property(nonatomic, readonly) BOOL rscFrameDurationSet;
@end
void RSCInstallDevices(CMVideoDimensions native);
BOOL RSCIsFakeDevice(id _Nullable device);
AVCaptureDevice *_Nullable RSCDeviceFor(AVCaptureDevicePosition position);

// Session.m
@interface RSCFakeConnection : AVCaptureConnection
@property(nonatomic) CGFloat rscAngle;
@property(nonatomic) BOOL rscMirrored;
@property(nonatomic) BOOL rscAutoMirror;
@property(nonatomic) BOOL rscEnabled;
@end
@interface RSCRunningSession : NSObject
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) RSCFakeDevice *device;
@property(nonatomic) CMVideoDimensions dimensions; // landscape
@property(nonatomic, copy) NSArray<AVCaptureOutput *> *outputs;
@property(nonatomic, copy) NSArray<AVCaptureVideoPreviewLayer *> *layers;
@end
void RSCInstallSession(void);
// Sessions that run with a fake video input, read on the engine queue.
NSArray<RSCRunningSession *> *RSCRunningSessions(void);
RSCFakeConnection *_Nullable RSCConnectionOf(id _Nullable outputOrLayer);
AVCaptureSession *_Nullable RSCSessionOf(AVCaptureOutput *output);
void RSCActiveFormatChanged(AVCaptureDevice *device);
// The pixel format an AVCaptureVideoDataOutput asked for.
OSType RSCPixelFormat(AVCaptureVideoDataOutput *output);
void RSCDeliver(AVCaptureVideoDataOutput *output, CMSampleBufferRef buffer);

// Engine.m
void RSCEngineStart(void);
void RSCEngineSessionsChanged(void);
CMVideoDimensions RSCOpenInitialVideo(void);
// The image the camera sees now, upright, and a CIContext to render it.
CIImage *_Nullable RSCCurrentImage(void);
CIContext *RSCContext(void);
CIImage *RSCOriented(CIImage *upright, CGFloat angle, BOOL mirror, CMVideoDimensions fill);
CMVideoDimensions RSCBufferDimensions(CMVideoDimensions landscape, CGFloat angle);
CVPixelBufferRef _Nullable RSCRender(CIImage *image, OSType format, CMVideoDimensions size) CF_RETURNS_RETAINED;

// Photo.m
void RSCInstallPhoto(void);

NS_ASSUME_NONNULL_END
