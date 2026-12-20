#import <UIKit/UIKit.h>
#if !TARGET_OS_SIMULATOR
#error The preview kit is only for the iOS Simulator.
#endif

// dyld-interposing.h ships with the macOS SDK only.
#define DYLD_INTERPOSE(_replacement, _replacee) \
    __attribute__((used)) static struct { const void *replacement; const void *replacee; } _interpose_##_replacee \
    __attribute__((section("__DATA,__interpose"))) = { (const void *)(unsigned long)&_replacement, (const void *)(unsigned long)&_replacee };

extern int RSPreviewKitMainMode(void);

// In host mode the app's own UIApplicationMain runs our delegate instead, so the app's root UI never starts.
static int rs_UIApplicationMain(int argc, char *_Nonnull *_Nullable argv, NSString *_Nullable principal, NSString *_Nullable delegate) {
    if (RSPreviewKitMainMode() == 1) {
        return UIApplicationMain(argc, argv, nil, @"RSPreviewHostDelegate");
    }
    return UIApplicationMain(argc, argv, principal, delegate);
}
DYLD_INTERPOSE(rs_UIApplicationMain, UIApplicationMain)

extern void RSPreviewKitStart(void);

// dyld exposes symbols before the Objective-C runtime has registered the image.
// A debugger interruption during dlopen can leave those symbols visible.
__attribute__((visibility("default"))) int RSInspectorReady = -1;

__attribute__((constructor)) static void rs_load(void) {
    RSPreviewKitStart();
    RSInspectorReady = 1;
}
