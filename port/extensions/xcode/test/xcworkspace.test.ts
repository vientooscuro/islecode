import { expect, test } from 'bun:test';

const { projectsOf } = require('../lib/xcworkspace');

test('projects of a workspace: group, container, nested groups and absolute locations', () => {
	const text = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace
   version = "1.0">
   <FileRef
      location = "group:App/App.xcodeproj">
   </FileRef>
   <Group
      location = "container:Libs"
      name = "Libs">
      <FileRef
         location = "group:Core/Core.xcodeproj">
      </FileRef>
   </Group>
   <FileRef
      location = "absolute:/elsewhere/Other.xcodeproj">
   </FileRef>
   <FileRef
      location = "group:Notes.md">
   </FileRef>
   <FileRef
      location = "self:">
   </FileRef>
</Workspace>`;
	expect(projectsOf(text, '/w/Main.xcworkspace')).toEqual(['/w/App/App.xcodeproj', '/w/Libs/Core/Core.xcodeproj', '/elsewhere/Other.xcodeproj']);
});

test('an empty or odd workspace has no projects', () => {
	expect(projectsOf('', '/w/Main.xcworkspace')).toEqual([]);
	expect(projectsOf('<Workspace version = "1.0"></Workspace>', '/w/Main.xcworkspace')).toEqual([]);
});
