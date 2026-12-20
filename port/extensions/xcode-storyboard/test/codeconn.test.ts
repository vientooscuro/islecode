import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as c from '../lib/codeconn.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';

const swift = `import UIKit

// class Fake {
final class HomeViewController: UIViewController {
    @IBOutlet weak var titleLabel: UILabel!
    let note = "class Home {"

    override func viewDidLoad() {
        super.viewDidLoad()
    }

    @IBAction func goTapped(_ sender: Any) {
        print("go")
    }
}

extension HomeViewController {}
`;

test('a Swift outlet goes after the last outlet, an action after the last action', () => {
	const outlet = c.swiftOutline(swift, 'HomeViewController', 'outlet', { name: 'tableView', type: 'UITableView' });
	const out = applyEdits(swift, [outlet!]);
	expect(out).toContain('    @IBOutlet weak var titleLabel: UILabel!\n    @IBOutlet weak var tableView: UITableView!\n');
	const action = c.swiftOutline(swift, 'HomeViewController', 'action', { name: 'saveTapped' });
	expect(applyEdits(swift, [action!])).toContain('        print("go")\n    }\n\n    @IBAction func saveTapped(_ sender: Any) {\n    }\n}');
});

test('with no members yet the line goes right after the opening brace', () => {
	const bare = 'class A: UIViewController {\n}\n';
	expect(applyEdits(bare, [c.swiftOutline(bare, 'A', 'outlet', { name: 'x', type: 'UIView' })!])).toBe('class A: UIViewController {\n    @IBOutlet weak var x: UIView!\n}\n');
	expect(applyEdits(bare, [c.swiftOutline(bare, 'A', 'action', { name: 'go' })!])).toBe('class A: UIViewController {\n\n    @IBAction func go(_ sender: Any) {\n    }\n}\n');
	expect(c.swiftOutline(bare, 'Missing', 'outlet', { name: 'x', type: 'UIView' })).toBeUndefined();
	expect(c.swiftOutline(bare, 'A; rm', 'outlet', { name: 'x', type: 'UIView' })).toBeUndefined();
});

test('class lookup ignores comments and strings; members are found in the class only', () => {
	expect(c.findSwiftClass(swift, 'Fake')).toBeUndefined();
	expect(c.hasMember(swift, 'HomeViewController', 'titleLabel')).toBe(true);
	expect(c.hasMember(swift, 'HomeViewController', 'gone')).toBe(false);
	expect(c.hasAction(swift, 'goTapped:')).toBe(true);
	expect(c.hasAction(swift, 'nope:')).toBe(false);
	expect(c.declaresClass(swift, 'HomeViewController')).toBe(true);
	expect(c.declaresClass(swift, 'Other')).toBe(false);
});

const header = '#import <UIKit/UIKit.h>\n\n@interface HomeViewController : UIViewController\n- (void)reload;\n@end\n';
const impl = '#import "HomeViewController.h"\n\n@interface HomeViewController ()\n@property (nonatomic, weak) IBOutlet UILabel *titleLabel;\n@end\n\n@implementation HomeViewController\n- (void)reload {}\n@end\n';

test('Objective-C: an outlet goes into the class extension, an action into the header and the implementation', () => {
	const outlet = c.objcEdits({ h: header, m: impl }, 'HomeViewController', 'outlet', { name: 'tableView', type: 'UITableView' })!;
	expect(outlet).toHaveLength(1);
	expect(outlet[0].part).toBe('m');
	expect(applyEdits(impl, outlet.map(({ part, ...e }: any) => e))).toContain('@interface HomeViewController ()\n@property (nonatomic, weak) IBOutlet UITableView *tableView;\n@property');
	const action = c.objcEdits({ h: header, m: impl }, 'HomeViewController', 'action', { name: 'save' })!;
	expect(action.map((e: any) => e.part).sort()).toEqual(['h', 'm']);
	expect(applyEdits(header, action.filter((e: any) => e.part === 'h').map(({ part, ...e }: any) => e))).toContain('- (IBAction)save:(id)sender;');
	expect(applyEdits(impl, action.filter((e: any) => e.part === 'm').map(({ part, ...e }: any) => e))).toContain('- (IBAction)save:(id)sender {\n}\n\n@end');
	expect(c.hasMember(impl, 'HomeViewController', 'titleLabel')).toBe(true);
	expect(c.hasMember(impl, 'HomeViewController', 'gone')).toBe(false);
});

const doc = openDocument(readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8'));

test('the connection element: an outlet under the controller, an action under the source with its default event', () => {
	const outlet = c.connectionElement(doc, 'outlet', { source: 'Lb2-01-stu', controller: 'Hom-e1-vc1', name: 'second' });
	expect(outlet.owner.id).toBe('Hom-e1-vc1');
	expect(outlet.spec.name).toBe('outlet');
	expect(outlet.spec.attrs.slice(0, 2)).toEqual([['property', 'second'], ['destination', 'Lb2-01-stu']]);
	const action = c.connectionElement(doc, 'action', { source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'save' });
	expect(action.spec.attrs.slice(0, 3)).toEqual([['selector', 'save:'], ['destination', 'Hom-e1-vc1'], ['eventType', 'touchUpInside']]);
	const out = applyEdits(doc.text, c.addConnectionEdits(doc, outlet.owner, outlet.spec));
	expect(openDocument(out).objects.get('Hom-e1-vc1').connections.map((x: any) => x.property)).toEqual(['titleLabel', 'rows', 'rows', 'second']);
});

test('a segue is added under its source with a checked identifier', () => {
	const out = openDocument(applyEdits(doc.text, c.addSegue(doc, { from: 'Hom-e1-vc1', to: 'Det-a1-vc2', kind: 'presentation', identifier: 'present' })));
	expect(out.objects.get('Hom-e1-vc1').connections.at(-1)).toMatchObject({ kind: 'segue', segueKind: 'presentation', identifier: 'present' });
	expect(() => c.addSegue(doc, { from: 'Hom-e1-vc1', to: 'Btn-01-xyz', kind: 'show' })).toThrow(/view controller/);
	expect(() => c.addSegue(doc, { from: 'Hom-e1-vc1', to: 'Det-a1-vc2', kind: 'evil' })).toThrow(/kind/);
	expect(() => c.addSegue(doc, { from: 'Hom-e1-vc1', to: 'Det-a1-vc2', kind: 'show', identifier: '"><x' })).toThrow(/identifier/);
});

test('a launch screen lists what it cannot hold', () => {
	const issues = c.launchScreenIssues(doc);
	expect(issues.some((i: any) => /custom class/.test(i.message))).toBe(true);
	expect(issues.some((i: any) => /outlet/.test(i.message))).toBe(true);
	expect(issues.some((i: any) => /segue/.test(i.message))).toBe(true);
});
