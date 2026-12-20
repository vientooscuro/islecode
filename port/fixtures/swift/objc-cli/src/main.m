#import "Shape.h"
#import "Summary.h"

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        Shape *square = [[Shape alloc] initWithName:@"square" side:3];
        Shape *tiny = [[Shape alloc] initWithName:@"tiny" side:0.5];
        NSArray<Shape *> *shapes = @[square, tiny];
        double area = [square area];
        NSLog(@"%@", DescribeShapes(shapes));
        printf("area %.1f\n", area);
    }
    return 0;
}
