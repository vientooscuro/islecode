// Rasterize only the symbols present in the document with the local OS. The canvas uses their alpha as a tintable mask.
#import <AppKit/AppKit.h>
#include <stdio.h>

static NSDictionary *render(NSString *key, NSString *name, NSFontWeight weight) {
    NSImage *source = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
    NSImageSymbolConfiguration *config = [NSImageSymbolConfiguration configurationWithPointSize:17 weight:weight];
    NSImage *image = [source imageWithSymbolConfiguration:config];
    NSSize size = image.size;
    if (!(size.width > 0 && size.height > 0 && size.width <= 100 && size.height <= 100)) return nil;
    NSInteger width = ceil(size.width * 3);
    NSInteger height = ceil(size.height * 3);
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
        pixelsWide:width pixelsHigh:height bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES
        isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
    if (!rep) return nil;
    NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
    if (!context) return nil;
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = context;
    [image drawInRect:NSMakeRect(0, 0, width, height) fromRect:NSZeroRect operation:NSCompositingOperationCopy fraction:1.0];
    [NSGraphicsContext restoreGraphicsState];
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!png.length || png.length > 24576) return nil;
    return @{@"name":key, @"png":[png base64EncodedStringWithOptions:0], @"width":@(size.width), @"height":@(size.height)};
}

int main(void) {
    @autoreleasepool {
        char input[8192];
        size_t bytes = fread(input, 1, sizeof(input), stdin);
        if (!bytes || bytes == sizeof(input)) return 1;
        NSArray *names = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:input length:bytes] options:0 error:NULL];
        if (![names isKindOfClass:NSArray.class] || names.count > 48) return 1;
        NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"].invertedSet;
        NSMutableArray *results = [NSMutableArray array];
        NSDictionary<NSString *, NSNumber *> *weights = @{
            @"ultraLight":@(NSFontWeightUltraLight), @"thin":@(NSFontWeightThin), @"light":@(NSFontWeightLight),
            @"regular":@(NSFontWeightRegular), @"medium":@(NSFontWeightMedium), @"semibold":@(NSFontWeightSemibold),
            @"bold":@(NSFontWeightBold), @"heavy":@(NSFontWeightHeavy), @"black":@(NSFontWeightBlack)
        };
        for (NSString *key in names) {
            if (![key isKindOfClass:NSString.class] || key.length > 140) continue;
            NSArray<NSString *> *parts = [key componentsSeparatedByString:@"@"];
            NSString *name = parts.firstObject;
            if (parts.count > 2 || !name.length || name.length > 128 || [name rangeOfCharacterFromSet:invalid].location != NSNotFound) continue;
            NSNumber *weight = weights[parts.count == 2 ? parts.lastObject : @"regular"];
            if (!weight) continue;
            NSDictionary *symbol = render(key, name, weight.doubleValue);
            if (symbol) [results addObject:symbol];
        }
        NSData *json = [NSJSONSerialization dataWithJSONObject:results options:0 error:NULL];
        if (!json || fwrite(json.bytes, 1, json.length, stdout) != json.length) return 1;
    }
    return 0;
}
