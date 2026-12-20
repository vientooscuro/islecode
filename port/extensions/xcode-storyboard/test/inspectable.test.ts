import { expect, test } from 'bun:test';
import { inspectableProperties } from '../lib/inspectable.js';

const expected = (...values: string[]) => values.map(value => {
	const [name, type] = value.split(':');
	return { name, type };
});

test('Swift inspectables belong to the requested class and its extensions, including writable computed properties', () => {
	const text = `
		class BadgePreview: UIView { @IBInspectable var leaked: Bool = false }
		@IBDesignable final class Badge: CustomView {
			@IBInspectable public var caption: String? = nil
			@IBInspectable
			internal var rounded: Bool = true
			@IBInspectable var border: CGFloat = 2 { didSet { redraw() } }
			@IBInspectable var tint: UIKit.UIColor!
			class Nested { @IBInspectable var leaked: UIColor? }
			func helper() { @IBInspectable var local: Bool = true }
		}
		extension Badge {
			@IBInspectable @objc dynamic var padding: Double {
				get { value }
				set(next) { value = next }
			}
		}
		extension App.Badge { @IBInspectable var icon: UIImage? { get { image } set { image = newValue } } }
		extension Other.Badge { @IBInspectable var wrongModule: String = "" }
	`;
	expect(inspectableProperties(text, 'swift', 'App.Badge')).toEqual(expected('caption:string', 'rounded:boolean', 'border:number', 'tint:color', 'padding:number', 'icon:image'));
});

test('a Swift extension in another file can stand on its own, without inferring property or optional scalar types', () => {
	const text = `
		extension Badge {
			@IBInspectable var centerPoint: CGPoint { get { .zero } set {} }
			@IBInspectable var available: CoreGraphics.CGSize { get { .zero } set {} }
			@IBInspectable var area: CGRect { get { .zero } set {} }
			@IBInspectable var integer: UInt32 { get { 2 } set {} }
			@IBInspectable var oldName: NSString! { get { nil } set {} }
			@IBInspectable var hidden: Bool { true }
			@IBInspectable var getter: CGFloat { get { compute { set {} } } }
			@IBInspectable var unsupported: MyModule.UIColor?
			@IBInspectable var boxed: NSNumber?
			@IBInspectable var unknown = 1
			@IBInspectable var optional: Int?
			@IBInspectable var options: [String]
		}
	`;
	expect(inspectableProperties(text, 'swift', 'Badge')).toEqual(expected('centerPoint:point', 'available:size', 'area:rect', 'integer:number', 'oldName:string'));
});

test('string delimiters, interpolation, comments and nested declarations never escape into the Swift class', () => {
	const text = String.raw`
		/* class Badge { /* nested */ @IBInspectable var wrong: Bool = false } */
		struct Holder { class Badge { @IBInspectable var nested: Bool = true } }
		class Badge: UIView {
			// @IBInspectable var commented: Bool = true
			private let raw = ##"""
				"}"; @IBInspectable var bogus: String = "..."
			"""##
			let literal = """
				@IBInspectable var bad: CGFloat = 2
				\(other("} @IBInspectable var bogus: Bool"))
			"""
			let escaped = #"@IBInspectable var bogus: String = \#"value\#""#
			@IBInspectable var real: Int = 7
		}
	`;
	expect(inspectableProperties(text, 'swift', 'Badge')).toEqual(expected('real:number'));
});

test('non-public setters, class members, unsafe names and conflicting declarations are omitted', () => {
	const text = `
		private extension Badge { @IBInspectable var inaccessible: String }
		class Badge {
			@IBInspectable private var first: String = ""
			fileprivate @IBInspectable var second: String?
			@IBInspectable public private(set) var value: Int = 1
			@IBInspectable static var shared: String = ""
			@IBInspectable let fixed: Bool = true
			@objc(alias) @IBInspectable var actual: Int = 1
			@IBInspectable var invalid.name: Bool
			@IBInspectable var bad$name: Bool
			@IBInspectable var return: String
			@IBInspectable var repeated: Int = 1
			@IBInspectable var ambiguous: CGFloat = 0
			var noAttribute: Bool
		}
		extension Badge {
			@IBInspectable var repeated: Int { get { 1 } set {} }
			@IBInspectable var ambiguous: String { get { "" } set {} }
		}
	`;
	expect(inspectableProperties(text, 'swift', 'Badge')).toEqual(expected('repeated:number'));
});

test('Objective-C interface, unnamed extension and category use supported scalar and object declarations', () => {
	const text = `
		@interface Other : UIView
		@property IBInspectable CGFloat unrelated;
		@end
		@interface Badge : UIView
		@property (nonatomic, getter=isEnabled) IBInspectable BOOL enabled;
		@property (nonatomic, copy, nullable) IBInspectable NSString *caption;
		@property (nonatomic) IBInspectable UIColor * _Nullable tint;
		@property(nonatomic, assign)
			IBInspectable NSInteger count;
		@property IBInspectable CGPoint offset;
		@property IBInspectable CGRect rect;
		@property IBInspectable CGSize size;
		@end
		@interface Badge ()
		@property IBInspectable CGFloat radius;
		@end
		@interface Badge(Custom)
		@property (strong) IBInspectable UIImage *icon;
		@property IBInspectable unsigned long long visits;
		@property IBInspectable NSUInteger amount;
		@end
	`;
	expect(inspectableProperties(text, 'objective-c', 'App.Badge')).toEqual(expected('enabled:boolean', 'caption:string', 'tint:color', 'count:number', 'offset:point', 'rect:rect', 'size:size', 'radius:number', 'icon:image', 'visits:number', 'amount:number'));
});

test('Objective-C declarations exclude readonly, macros, other containers, literals and invalid declarators', () => {
	const text = String.raw`
		@interface Badge (Category)
		#define HIDDEN(x) \
			@property IBInspectable int fake;
		@property(readonly) IBInspectable NSString *first;
		@property(class, nonatomic) IBInspectable BOOL second;
		@property IBInspectable UIColor objectMissingPointer;
		@property IBInspectable double bad-name;
		@property IBInspectable MyAlias guess;
		@property IBInspectable USInteger misspelling;
		@property IBInspectable int x, y;
		@property NSInteger regular;
		/* @property IBInspectable int comment; */
		@end
		@implementation Badge
		- (void)foo { NSString *value = @"@interface Badge @property IBInspectable int foo; @end"; }
		@end
		auto bad = R"tag( " @interface Badge @property IBInspectable int fake; @end )tag";
		@interface Badge (Layout)
		@property IBInspectable double width;
		@end
	`;
	expect(inspectableProperties(text, 'objective-cpp', 'Badge')).toEqual(expected('width:number'));
	expect(inspectableProperties('@interface Badge\n@property IBInspectable CGFloat radius;\n@end', 'objc', 'Badge')).toEqual(expected('radius:number'));
});

test('bad or oversized input cannot determine the match pattern or grow the result indefinitely', () => {
	const source = 'class Badge { @IBInspectable var x: String = "" }';
	for (const name of ['.*', 'Badge$|Other', 'Badge]', 'A.'.repeat(300), null, { toString: [] }]) {
		expect(inspectableProperties(source, 'swift', name)).toEqual([]);
	}
	expect(inspectableProperties(source, 'typescript', 'Badge')).toEqual([]);
	expect(inspectableProperties(source.slice(0, -1), 'swift', 'Badge')).toEqual([]);
	expect(inspectableProperties(source + ' '.repeat(1048576), 'swift', 'Badge')).toEqual([]);
	const many = Array.from({ length: 1000 }, (_, i) => '@IBInspectable var x' + i + ': Int = 0').join('\n');
	expect(inspectableProperties('class Badge { ' + many + ' }', 'swift', 'Badge')).toHaveLength(256);
});
