#import "Tally.h"

@implementation Tally {
    NSInteger _count;
}

- (instancetype)initWithLabel:(NSString *)label {
    self = [super init];
    if (self) {
        _label = [label copy];
    }
    return self;
}

- (NSInteger)increment {
    _count += 1;
    return _count;
}

@end
