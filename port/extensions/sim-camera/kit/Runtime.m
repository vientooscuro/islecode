#import "SimCamera.h"
#include <dlfcn.h>
#include <stdio.h>

void RSCLog(NSString *format, ...) {
    va_list args;
    va_start(args, format);
    NSString *text = [[NSString alloc] initWithFormat:format arguments:args];
    va_end(args);
    fprintf(stderr, "[SimulatorCamera] %s\n", text.UTF8String);
    fflush(stderr);
}

static IMP Swizzle(Class cls, SEL sel, id block) {
    Method method = class_getInstanceMethod(cls, sel);
    if (!method) {
        return NULL;
    }
    IMP replacement = imp_implementationWithBlock(block);
    IMP previous = method_getImplementation(method);
    if (!class_addMethod(cls, sel, replacement, method_getTypeEncoding(method))) {
        previous = method_setImplementation(method, replacement);
    }
    return previous;
}

IMP RSCSwizzle(Class cls, SEL sel, id block) {
    return Swizzle(cls, sel, block);
}

IMP RSCSwizzleClass(Class cls, SEL sel, id block) {
    return Swizzle(object_getClass(cls), sel, block);
}

BOOL RSCCalledByAVFoundation(const void *returnAddress) {
    Dl_info info;
    if (!dladdr(returnAddress, &info) || !info.dli_fname) return NO;
    const char *path = info.dli_fname;
    return strstr(path, "/AVFCapture.framework/") || strstr(path, "/AVFoundation.framework/") || strstr(path, "/AVFCore.framework/") || strstr(path, "/CMCapture.framework/");
}

void RSCKeep(id object) {
    static NSMutableArray *kept;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ kept = [NSMutableArray array]; });
    @synchronized(kept) {
        [kept addObject:object];
    }
}

__attribute__((constructor)) static void RSCLoad(void) {
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    if (!environment[@"RS_SIMCAM_VIDEO"] && !environment[@"RS_SIMCAM_CONTROL"]) {
        RSCLog(@"RS_SIMCAM_VIDEO is not set: the camera stays off.");
        return;
    }
    @autoreleasepool {
        CMVideoDimensions native = RSCOpenInitialVideo();
        RSCInstallDevices(native);
        RSCInstallSession();
        RSCInstallPhoto();
        RSCEngineStart();
    }
}
