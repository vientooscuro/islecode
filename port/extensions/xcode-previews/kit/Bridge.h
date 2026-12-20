#import <UIKit/UIKit.h>

// Touch synthesis (Touch.m): phase 0 began, 1 moved, 2 ended. Returns NO when UIKit's private touch API is not as expected.
BOOL RSSendTouch(UIWindow *window, CGPoint point, int phase, NSTimeInterval timestamp);
