#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface Shape : NSObject
@property (nonatomic, copy, readonly) NSString *name;
@property (nonatomic, readonly) double side;
- (instancetype)initWithName:(NSString *)name side:(double)side NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;
- (double)area;
@end

NS_ASSUME_NONNULL_END
