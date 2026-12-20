#import "Summary.h"
#include <numeric>
#include <vector>

NSString *DescribeShapes(NSArray<Shape *> *shapes) {
    std::vector<double> areas;
    for (Shape *shape in shapes) {
        areas.push_back([shape area]);
    }
    double total = std::accumulate(areas.begin(), areas.end(), 0.0);
    return [NSString stringWithFormat:@"%lu shapes, total area %.1f", (unsigned long)areas.size(), total];
}
