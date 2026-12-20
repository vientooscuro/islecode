#import "Counter.h"

@implementation Counter

- (instancetype)initWithLabel:(NSString *)label {
    self = [super init];
    if (self) {
        _label = [label copy];
    }
    return self;
}

- (NSInteger)increment {
    _value += 1;
    return _value;
}

@end
