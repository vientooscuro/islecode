#import "Shape.h"

@implementation Shape

- (instancetype)initWithName:(NSString *)name side:(double)side {
    self = [super init];
    if (self) {
        _name = [name copy];
        _side = side;
    }
    return self;
}

- (double)area {
    return _side * _side;
}

@end
