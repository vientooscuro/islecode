import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import * as cc from '../lib/codeconn.js';
import * as simulator from '../lib/simulator.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';
import { warmUp } from './helpers';

// An outlet and an action made by the editor, in a small xcodegen project: it builds, and the action fires on a simulator.
// RSCODE_CONNECT_PROOF=build (xcodebuild, through build-slot) then RSCODE_CONNECT_PROOF=run (through sim-slot); RSCODE_PROOF_DIR is the work folder.
const mode = process.env.RSCODE_CONNECT_PROOF;
const dir = process.env.RSCODE_PROOF_DIR ?? '';
warmUp();

const base = `import UIKit

final class ViewController: UIViewController {
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        view.subviews.compactMap { $0 as? UIButton }.first?.sendActions(for: .touchUpInside)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            let label = (self.value(forKey: "titleLabel") as? UILabel)?.text ?? "nil"
            try? "label=\\(label)".write(toFile: CommandLine.arguments[1] + ".label", atomically: true, encoding: .utf8)
            exit(0)
        }
    }
}
`;

const storyboard = `<?xml version="1.0" encoding="UTF-8"?>
<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" version="3.0" toolsVersion="22505" targetRuntime="iOS.CocoaTouch" propertyAccessControl="none" useAutolayout="YES" useTraitCollections="YES" useSafeAreas="YES" colorMatched="YES" initialViewController="Vc1-aa-bbb">
    <device id="retina6_12" orientation="portrait" appearance="light"/>
    <dependencies>
        <deployment identifier="iOS"/>
        <plugIn identifier="com.apple.InterfaceBuilder.IBCocoaTouchPlugin" version="22504"/>
        <capability name="Safe area layout guides" minToolsVersion="9.0"/>
        <capability name="System colors in document resources" minToolsVersion="11.0"/>
        <capability name="documents saved in the Xcode 8 format" minToolsVersion="8.0"/>
    </dependencies>
    <scenes>
        <!--View Controller-->
        <scene sceneID="Scn-01-abc">
            <objects>
                <viewController id="Vc1-aa-bbb" customClass="ViewController" customModuleProvider="target" sceneMemberID="viewController">
                    <view key="view" contentMode="scaleToFill" id="Vw1-aa-bbb">
                        <rect key="frame" x="0.0" y="0.0" width="393" height="852"/>
                        <autoresizingMask key="autoresizingMask" widthSizable="YES" heightSizable="YES"/>
                        <subviews>
                            <label opaque="NO" userInteractionEnabled="NO" contentMode="left" horizontalHuggingPriority="251" verticalHuggingPriority="251" fixedFrame="YES" text="start" textAlignment="natural" lineBreakMode="tailTruncation" baselineAdjustment="alignBaselines" adjustsFontSizeToFit="NO" translatesAutoresizingMaskIntoConstraints="NO" id="Lb1-aa-bbb">
                                <rect key="frame" x="20" y="100" width="200" height="21"/>
                                <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                                <fontDescription key="fontDescription" type="system" pointSize="17"/>
                                <nil key="textColor"/>
                                <nil key="highlightedColor"/>
                            </label>
                            <button opaque="NO" contentMode="scaleToFill" fixedFrame="YES" contentHorizontalAlignment="center" contentVerticalAlignment="center" buttonType="system" lineBreakMode="middleTruncation" translatesAutoresizingMaskIntoConstraints="NO" id="Bt1-aa-bbb">
                                <rect key="frame" x="20" y="150" width="100" height="30"/>
                                <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                                <state key="normal" title="Go"/>
                            </button>
                        </subviews>
                        <viewLayoutGuide key="safeArea" id="Sa1-aa-bbb"/>
                        <color key="backgroundColor" systemColor="systemBackgroundColor"/>
                    </view>
                </viewController>
                <placeholder placeholderIdentifier="IBFirstResponder" id="Fr1-aa-bbb" userLabel="First Responder" customClass="UIResponder" sceneMemberID="firstResponder"/>
            </objects>
            <point key="canvasLocation" x="0.0" y="0.0"/>
        </scene>
    </scenes>
    <resources>
        <systemColor name="systemBackgroundColor">
            <color white="1" alpha="1" colorSpace="custom" customColorSpace="genericGamma22GrayColorSpace"/>
        </systemColor>
    </resources>
</document>
`;

const yml = `name: Fire
options:
  bundleIdPrefix: com.rscode
targets:
  Fire:
    type: application
    platform: iOS
    deploymentTarget: "17.0"
    sources: [Sources]
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: com.rscode.fire
        GENERATE_INFOPLIST_FILE: YES
        SWIFT_VERSION: "5.0"
        CODE_SIGNING_ALLOWED: NO
        MARKETING_VERSION: "1.0"
        CURRENT_PROJECT_VERSION: "1"
    info:
      path: Sources/Info.plist
      properties:
        UILaunchScreen: {}
        UIApplicationSceneManifest:
          UIApplicationSupportsMultipleScenes: false
          UISceneConfigurations:
            UIWindowSceneSessionRoleApplication:
              - UISceneConfigurationName: Default
                UISceneDelegateClassName: Fire.SceneDelegate
`;

test.skipIf(mode !== 'build')('the generated outlet and action build with xcodegen and xcodebuild', async () => {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, 'Sources'), { recursive: true });
	// What the editor writes: the class lines and the connection elements.
	const outlet = cc.swiftOutline(base, 'ViewController', 'outlet', { name: 'titleLabel', type: 'UILabel' })!;
	let swift = applyEdits(base, [outlet]);
	const action = cc.swiftOutline(swift, 'ViewController', 'action', { name: 'tapped' })!;
	swift = applyEdits(swift, [action]);
	expect(swift).toContain('@IBOutlet weak var titleLabel: UILabel!');
	swift = swift.replace('@IBAction func tapped(_ sender: Any) {\n    }', '@IBAction func tapped(_ sender: Any) {\n        titleLabel.text = "fired"\n    }');
	expect(swift).toContain('titleLabel.text = "fired"');
	let doc = openDocument(storyboard);
	let text = storyboard;
	const o = cc.connectionElement(doc, 'outlet', { source: 'Lb1-aa-bbb', controller: 'Vc1-aa-bbb', name: 'titleLabel' });
	text = applyEdits(text, cc.addConnectionEdits(doc, o.owner, o.spec));
	doc = openDocument(text);
	const a = cc.connectionElement(doc, 'action', { source: 'Bt1-aa-bbb', controller: 'Vc1-aa-bbb', name: 'tapped' });
	text = applyEdits(text, cc.addConnectionEdits(doc, a.owner, a.spec));
	expect(text).toContain('<action selector="tapped:" destination="Vc1-aa-bbb" eventType="touchUpInside"');
	writeFileSync(join(dir, 'Sources/ViewController.swift'), swift);
	writeFileSync(join(dir, 'Sources/Main.storyboard'), text);
	writeFileSync(join(dir, 'Sources/AppDelegate.swift'), `import UIKit
@main final class AppDelegate: UIResponder, UIApplicationDelegate {}
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = UIStoryboard(name: "Main", bundle: nil).instantiateInitialViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}
`);
	writeFileSync(join(dir, 'project.yml'), yml);
	const gen = await capture('xcodegen', ['generate', '--spec', join(dir, 'project.yml'), '--project', dir], { maxBytes: 1 << 20 });
	expect(gen.code, gen.stdout + gen.stderr).toBe(0);
	const build = await capture('xcodebuild', ['-project', join(dir, 'Fire.xcodeproj'), '-scheme', 'Fire', '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator', '-derivedDataPath', join(dir, 'dd'), 'build', 'CODE_SIGNING_ALLOWED=NO'], { maxBytes: 8 << 20 });
	expect(build.code, build.stdout.slice(-2000)).toBe(0);
	const app = join(dir, 'dd/Build/Products/Debug-iphonesimulator/Fire.app');
	expect(existsSync(app)).toBe(true);
	const sign = await capture('codesign', ['--force', '--sign', '-', app]);
	expect(sign.code).toBe(0);
}, 900000);

test.skipIf(mode !== 'run')('on a simulator the outlet is connected and the action fires', async () => {
	const app = join(dir, 'dd/Build/Products/Debug-iphonesimulator/Fire.app');
	const udid = await simulator.ensureBooted({ name: `${process.env.RSCODE_STORYBOARD_SIM_NAME ?? 'RSCode Storyboard Proof'} iPhone 16`, type: 'iPhone-16' });
	try {
		const marker = join(dir, 'marker');
		rmSync(`${marker}.label`, { force: true });
		expect((await simulator.simctl(['install', udid, app])).code).toBe(0);
		const limit = AbortSignal.timeout(90000);
		await simulator.simctl(['launch', '--console', '--terminate-running-process', udid, 'com.rscode.fire', marker], { signal: limit }).catch(() => undefined);
		expect(readFileSync(`${marker}.label`, 'utf8')).toBe('label=fired');
	} finally {
		await simulator.shutdown(udid);
	}
}, 600000);
