#import <UIKit/UIKit.h>
#if !TARGET_OS_SIMULATOR
#error The preview kit is only for the iOS Simulator.
#endif

// Touch synthesis (Touch.m): phase 0 began, 1 moved, 2 ended. Returns NO when UIKit's private touch API is not as expected.
BOOL RSSendTouch(UIWindow *window, CGPoint point, int phase, NSTimeInterval timestamp);
