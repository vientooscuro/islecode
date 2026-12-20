// The messages a session posts for a model text, for the page tests.
import { createSession } from '../../lib/session.js';

export async function sessionMessages(text: string, extra: unknown[] = []): Promise<any[]> {
	const posted: any[] = [];
	const session = createSession({
		getText: () => text, getVersion: () => 1, post: (m: unknown) => void posted.push(m), applyEdits: async () => true, showError: () => {}, openText: () => {},
		ask: async () => undefined, showUsages: async () => {}, run: async () => {},
	});
	await session.onMessage({ type: 'ready' });
	return [...posted, ...extra];
}

/** A synthetic model of `count` entities in a ring of relationships, for the readability check. */
export function bigModel(count: number): string {
	const entities: string[] = [];
	const elements: string[] = [];
	for (let i = 0; i < count; i++) {
		const next = (i + 1) % count;
		const prev = (i + count - 1) % count;
		entities.push(`    <entity name="Entity${i}" representedClassName="Entity${i}" syncable="YES" codeGenerationType="class"${i % 7 === 3 && i > 0 ? ` parentEntity="Entity${i - 1}"` : ''}>
        <attribute name="id" attributeType="UUID" usesScalarValueType="NO"/>
        <attribute name="title${i}" optional="YES" attributeType="String"/>
        <attribute name="count" attributeType="Integer 32" defaultValueString="0" usesScalarValueType="YES"/>
        <relationship name="next" optional="YES" maxCount="1" deletionRule="Nullify" destinationEntity="Entity${next}" inverseName="prev" inverseEntity="Entity${next}"/>
        <relationship name="prev" optional="YES" maxCount="1" deletionRule="Nullify" destinationEntity="Entity${prev}" inverseName="next" inverseEntity="Entity${prev}"/>
    </entity>`);
		if (i % 5 !== 4) elements.push(`        <element name="Entity${i}" positionX="${(i % 10) * 220}" positionY="${Math.floor(i / 10) * 190}" width="128" height="104"/>`);
	}
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="25533" systemVersion="25A354" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n${entities.join('\n')}\n    <elements>\n${elements.join('\n')}\n    </elements>\n</model>`;
}

/** One entity with `count` attributes, for the check that the table draws the rows in view only. */
export function wideModel(count: number): string {
	const rows = Array.from({ length: count }, (_, i) => `        <attribute name="a${i}" optional="YES" attributeType="String" defaultValueString="v${i}"/>`).join('\n');
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="25533" systemVersion="25A354" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n    <entity name="Wide" representedClassName="Wide" syncable="YES" codeGenerationType="class">\n${rows}\n    </entity>\n    <elements/>\n</model>`;
}
