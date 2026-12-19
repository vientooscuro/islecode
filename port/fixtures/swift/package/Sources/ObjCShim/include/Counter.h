#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface Counter : NSObject
@property (nonatomic, readonly) NSInteger value;
@property (nonatomic, copy, readonly) NSString *label;
- (instancetype)initWithLabel:(NSString *)label NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;
- (NSInteger)increment;
@end

NS_ASSUME_NONNULL_END
