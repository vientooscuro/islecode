// The Dock menu of the app while it does not run. The Dock loads this plug-in into a system process and shows its items
// above Options. The running app gives its own menu (app/src/workbench/menubar/dock.rs), which lists the same tools:
// change both together, port/tools/macos/dock-menu.test.ts compares them.
//
// Everything here is best effort: an item whose folder this process cannot see is left out.
#import <AppKit/AppKit.h>
#import <pwd.h>
#import <unistd.h>

// Many apps' plug-ins share one process, so the class name has to be the app's own.
@interface RSCodeDockTilePlugIn : NSObject <NSDockTilePlugIn>
// The Dock runs the action after `dockMenu` returned: a menu nobody keeps ignores the click.
@property(nonatomic, strong) NSMenu *menu;
@end

@implementation RSCodeDockTilePlugIn

- (void)setDockTile:(NSDockTile *)dockTile {
	if (!dockTile) {
		self.menu = nil;
	}
}

- (NSMenu *)dockMenu {
	NSArray<NSURL *> *xcodes = [self xcodes];
	NSMenu *menu = [self newMenu:@""];
	if (xcodes.count) {
		[self add:@"Xcode" url:xcodes.firstObject to:menu];
	}
	[self addTools:@[
		@[@"Simulator", @"Simulator.app"],
		@[@"Device Hub", @"DeviceHub.app"],
		@[@"Instruments", @"Instruments.app"],
	] of:xcodes to:menu];

	NSMenu *more = [self newMenu:@"More Developer Tools"];
	[self addTools:@[
		@[@"Accessibility Inspector", @"Accessibility Inspector.app"],
		@[@"Create ML", @"Create ML.app"],
		@[@"FileMerge", @"FileMerge.app"],
		@[@"Icon Composer", @"Icon Composer.app"],
		@[@"Reality Composer Pro", @"Reality Composer Pro.app"],
	] of:xcodes to:more];
	[self addGroup:@[
		@[@"Activity Monitor", @"/System/Applications/Utilities/Activity Monitor.app"],
		@[@"Console", @"/System/Applications/Utilities/Console.app"],
	] to:more];
	[self addGroup:@[
		@[@"Derived Data", [self folder:@"IDECustomDerivedDataLocation" or:@"DerivedData"]],
		@[@"Archives", [self folder:@"IDECustomDistributionArchivesLocation" or:@"Archives"]],
	] to:more];
	if (more.numberOfItems) {
		NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:more.title action:nil keyEquivalent:@""];
		item.submenu = more;
		[menu addItem:item];
	}
	self.menu = menu;
	return menu;
}

- (NSMenu *)newMenu:(NSString *)title {
	NSMenu *menu = [[NSMenu alloc] initWithTitle:title];
	menu.autoenablesItems = NO;
	return menu;
}

- (void)add:(NSString *)title url:(NSURL *)url to:(NSMenu *)menu {
	NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:@selector(open:) keyEquivalent:@""];
	item.target = self;
	item.representedObject = url;
	[menu addItem:item];
}

// Each tool from the first Xcode that has it.
- (void)addTools:(NSArray<NSArray<NSString *> *> *)tools of:(NSArray<NSURL *> *)xcodes to:(NSMenu *)menu {
	for (NSArray<NSString *> *tool in tools) {
		NSURL *found = nil;
		for (NSURL *xcode in xcodes) {
			for (NSString *folder in @[@"Contents/Applications", @"Contents/Developer/Applications"]) {
				NSURL *url = [[xcode URLByAppendingPathComponent:folder] URLByAppendingPathComponent:tool[1]];
				if (!found && [self isFolder:url.path]) {
					found = url;
				}
			}
		}
		if (found) {
			[self add:tool[0] url:found to:menu];
		}
	}
}

- (void)addGroup:(NSArray<NSArray<NSString *> *> *)group to:(NSMenu *)menu {
	BOOL separate = menu.numberOfItems > 0;
	for (NSArray<NSString *> *entry in group) {
		if (![self isFolder:entry[1]]) {
			continue;
		}
		if (separate) {
			[menu addItem:NSMenuItem.separatorItem];
			separate = NO;
		}
		[self add:entry[0] url:[NSURL fileURLWithPath:entry[1]] to:menu];
	}
}

- (BOOL)isFolder:(NSString *)path {
	BOOL folder = NO;
	return path.isAbsolutePath && [NSFileManager.defaultManager fileExistsAtPath:path isDirectory:&folder] && folder;
}

// The Xcode of xcode-select first, then the one LaunchServices prefers, then the rest of the Applications folders.
- (NSArray<NSURL *> *)xcodes {
	NSMutableOrderedSet<NSString *> *paths = [NSMutableOrderedSet orderedSet];
	NSFileManager *files = NSFileManager.defaultManager;
	NSString *selected = [files destinationOfSymbolicLinkAtPath:@"/var/db/xcode_select_link" error:nil];
	if ([selected hasSuffix:@".app/Contents/Developer"]) {
		[paths addObject:selected.stringByDeletingLastPathComponent.stringByDeletingLastPathComponent];
	}
	NSString *preferred = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:@"com.apple.dt.Xcode"].path;
	if (preferred) {
		[paths addObject:preferred];
	}
	for (NSString *folder in @[@"/Applications", [[self home] stringByAppendingPathComponent:@"Applications"]]) {
		for (NSString *name in [[files contentsOfDirectoryAtPath:folder error:nil] sortedArrayUsingSelector:@selector(compare:)]) {
			if ([name hasPrefix:@"Xcode"] && [name hasSuffix:@".app"]) {
				[paths addObject:[folder stringByAppendingPathComponent:name]];
			}
		}
	}
	NSMutableArray<NSURL *> *xcodes = [NSMutableArray array];
	for (NSString *path in paths) {
		if ([files fileExistsAtPath:[path stringByAppendingPathComponent:@"Contents/Developer/usr/bin/xcodebuild"]]) {
			[xcodes addObject:[NSURL fileURLWithPath:path]];
		}
	}
	return xcodes;
}

// The home folder of the user. A sandboxed host process has another one in NSHomeDirectory.
- (NSString *)home {
	struct passwd *user = getpwuid(getuid());
	return user && user->pw_dir ? @(user->pw_dir) : NSHomeDirectory();
}

// The place of Xcode's own preference, else its default.
- (NSString *)folder:(NSString *)key or:(NSString *)name {
	id value = CFBridgingRelease(CFPreferencesCopyAppValue((__bridge CFStringRef)key, CFSTR("com.apple.dt.Xcode")));
	if ([value isKindOfClass:NSString.class] && [value length]) {
		return value;
	}
	return [[[self home] stringByAppendingPathComponent:@"Library/Developer/Xcode"] stringByAppendingPathComponent:name];
}

- (void)open:(NSMenuItem *)item {
	NSURL *url = item.representedObject;
	if (![url.pathExtension isEqualToString:@"app"]) {
		[NSWorkspace.sharedWorkspace openURL:url];
		return;
	}
	[NSWorkspace.sharedWorkspace openApplicationAtURL:url configuration:NSWorkspaceOpenConfiguration.configuration completionHandler:^(NSRunningApplication *app, NSError *error) {
		if (!app) {
			NSLog(@"Cannot open %@ from the Dock menu: %@", url.path, error);
		}
	}];
}

@end
