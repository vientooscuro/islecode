#import <UIKit/UIKit.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import "Bridge.h"

// Synthesizes touches inside the app, the way KIF and EarlGrey do: a UITouch filled through UIKit's private setters,
// an IOHIDEvent so gesture recognizers see a real digitizer, and UIApplication's own sendEvent:. Every private call is
// checked with respondsToSelector:, so a changed UIKit makes RSSendTouch return NO instead of crashing.
typedef void *IOHIDEventRef;
typedef IOHIDEventRef (*CreateDigitizer)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef IOHIDEventRef (*CreateFinger)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
typedef void (*AppendEvent)(IOHIDEventRef, IOHIDEventRef, uint32_t);
typedef void (*SetSender)(IOHIDEventRef, uint64_t);
typedef void (*SetInteger)(IOHIDEventRef, uint32_t, long);

static UITouch *gTouch;

static BOOL responds(id object, SEL selector) { return [object respondsToSelector:selector]; }

static IOHIDEventRef makeEvent(CGPoint point, int phase, UIWindow *window) {
    static CreateDigitizer digitizer; static CreateFinger finger; static AppendEvent append; static SetInteger setInteger; static SetSender setSender;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
        digitizer = (CreateDigitizer)dlsym(handle, "IOHIDEventCreateDigitizerEvent");
        finger = (CreateFinger)dlsym(handle, "IOHIDEventCreateDigitizerFingerEvent");
        append = (AppendEvent)dlsym(handle, "IOHIDEventAppendEvent");
        setInteger = (SetInteger)dlsym(handle, "IOHIDEventSetIntegerValue");
        setSender = (SetSender)dlsym(handle, "IOHIDEventSetSenderID");
    });
    if (!digitizer || !finger || !append || !setInteger) { return NULL; }
    uint64_t time = mach_absolute_time();
    CGSize size = window.bounds.size;
    double x = point.x / size.width, y = point.y / size.height;
    BOOL touching = phase != 2;
    // eventMask: range 1, touch 2, position 4.
    uint32_t mask = (phase == 0 ? 3 : (phase == 1 ? 4 : 3));
    IOHIDEventRef parent = digitizer(kCFAllocatorDefault, time, 3, 0, 0, mask, 0, x, y, 0, 0, 0, touching, touching, 0);
    IOHIDEventRef child = finger(kCFAllocatorDefault, time, 1, 2, mask, x, y, 0, touching ? 1 : 0, 0, touching, touching, 0);
    // kIOHIDEventFieldDigitizerIsDisplayIntegrated
    setInteger(parent, 0xb0019, 1);
    // The sender id of the simulator's digitizer; UIKit drops touches from unknown senders.
    if (setSender) { setSender(parent, 0x8000000817319372); }
    append(parent, child, 0);
    CFRelease(child);
    return parent;
}

BOOL RSSendTouch(UIWindow *window, CGPoint point, int phase, NSTimeInterval timestamp) {
    UIApplication *app = UIApplication.sharedApplication;
    SEL touchesEvent = NSSelectorFromString(@"_touchesEvent");
    if (!window || !responds(app, touchesEvent)) { return NO; }
    UIEvent *event = ((UIEvent *(*)(id, SEL))objc_msgSend)(app, touchesEvent);
    if (phase == 0) {
        UITouch *touch = [UITouch new];
        SEL setPhase = NSSelectorFromString(@"setPhase:"), setTap = NSSelectorFromString(@"setTapCount:"), setIsTap = NSSelectorFromString(@"setIsTap:"),
            location = NSSelectorFromString(@"_setLocationInWindow:resetPrevious:"), setView = NSSelectorFromString(@"setView:"), setWindow = NSSelectorFromString(@"setWindow:"),
            first = NSSelectorFromString(@"_setIsFirstTouchForView:"), setTime = NSSelectorFromString(@"setTimestamp:");
        for (NSValue *selector in @[[NSValue valueWithPointer:setPhase], [NSValue valueWithPointer:setTap], [NSValue valueWithPointer:location], [NSValue valueWithPointer:setView], [NSValue valueWithPointer:setWindow], [NSValue valueWithPointer:setTime]]) {
            if (!responds(touch, selector.pointerValue)) { return NO; }
        }
        UIView *hit = [window hitTest:point withEvent:nil];
        ((void (*)(id, SEL, NSInteger))objc_msgSend)(touch, setTap, 1);
        if (responds(touch, setIsTap)) { ((void (*)(id, SEL, BOOL))objc_msgSend)(touch, setIsTap, YES); }
        ((void (*)(id, SEL, NSInteger))objc_msgSend)(touch, setPhase, UITouchPhaseBegan);
        ((void (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(touch, location, point, YES);
        ((void (*)(id, SEL, id))objc_msgSend)(touch, setView, hit);
        ((void (*)(id, SEL, id))objc_msgSend)(touch, setWindow, window);
        if (responds(touch, first)) { ((void (*)(id, SEL, BOOL))objc_msgSend)(touch, first, YES); }
        ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, setTime, timestamp);
        if (responds(touch, NSSelectorFromString(@"setGestureView:"))) { ((void (*)(id, SEL, id))objc_msgSend)(touch, NSSelectorFromString(@"setGestureView:"), hit); }
        NSLog(@"RS touch hit %@ at %@", hit, NSStringFromCGPoint(point));
        gTouch = touch;
    }
    UITouch *touch = gTouch;
    if (!touch) { return NO; }
    if (phase != 0) {
        ((void (*)(id, SEL, NSInteger))objc_msgSend)(touch, NSSelectorFromString(@"setPhase:"), phase == 1 ? UITouchPhaseMoved : UITouchPhaseEnded);
        ((void (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(touch, NSSelectorFromString(@"_setLocationInWindow:resetPrevious:"), point, NO);
        ((void (*)(id, SEL, NSTimeInterval))objc_msgSend)(touch, NSSelectorFromString(@"setTimestamp:"), timestamp);
    }
    SEL clear = NSSelectorFromString(@"_clearTouches"), add = NSSelectorFromString(@"_addTouch:forDelayedDelivery:"), setHID = NSSelectorFromString(@"_setHIDEvent:");
    if (!responds(event, clear) || !responds(event, add)) { return NO; }
    ((void (*)(id, SEL))objc_msgSend)(event, clear);
    ((void (*)(id, SEL, id, BOOL))objc_msgSend)(event, add, touch, NO);
    IOHIDEventRef hid = makeEvent(point, phase, window);
    SEL touchHID = NSSelectorFromString(@"_setHidEvent:");
    if (hid && responds(event, setHID)) { ((void (*)(id, SEL, IOHIDEventRef))objc_msgSend)(event, setHID, hid); }
    if (hid && responds(touch, touchHID)) { ((void (*)(id, SEL, IOHIDEventRef))objc_msgSend)(touch, touchHID, hid); }
    NSLog(@"RS touch sel hidEvent(event)=%d hidEvent(touch)=%d hid=%p phase=%d", responds(event, setHID), responds(touch, touchHID), hid, phase);
    [app sendEvent:event];
    NSLog(@"RS touch after phase=%d allTouches=%lu", phase, (unsigned long)event.allTouches.count);
    if (phase == 0) { for (UIView *v = touch.view; v; v = v.superview) { NSLog(@"RS gr %@ -> %@", v.class, v.gestureRecognizers); } NSLog(@"RS gr touch %@", [touch valueForKey:@"gestureRecognizers"]); }
    if (hid) { CFRelease(hid); }
    if (phase == 2) { gTouch = nil; }
    return YES;
}
