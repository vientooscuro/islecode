'use strict';
// A 50-scene storyboard made from the Home scene of the fixture, for the speed check: `node fifty.js <out file>`.
const fs = require('node:fs');
const path = require('node:path');
const { newId } = require('../../lib/format');

function build() {
	const text = fs.readFileSync(path.join(__dirname, '../fixtures/Main.storyboard'), 'utf8');
	const start = text.indexOf('        <!--Home-->');
	const end = text.indexOf('        <!--Detail-->');
	const scene = text.slice(start, end);
	const used = new Set();
	const scenes = [];
	for (let i = 0; i < 50; i++) {
		let copy = scene.replace('customClass="HomeViewController" customModule="Demo" customModuleProvider="target" ', '');
		for (const id of new Set(copy.match(/(?<=id=")[^"]+(?=")|(?<=sceneID=")[^"]+(?=")/g))) {
			copy = copy.split(`"${id}"`).join(`"${newId(used)}"`);
		}
		copy = copy.replace(/<outlet[^>]*\/>|<outletCollection[^>]*\/>|<action[^>]*\/>/g, '').replace(/<segue[^>]*\/>/g, '');
		copy = copy.replace(/(<point key="canvasLocation" x=")[^"]*(" y=")[^"]*"/, `$1${(i % 10) * 460}$2${Math.floor(i / 10) * 960}"`);
		copy = copy.replace('<!--Home-->', `<!--Screen ${i + 1}-->`);
		scenes.push(copy);
	}
	const head = text.slice(0, text.indexOf('        <!--Navigation Controller-->'));
	const tail = text.slice(text.indexOf('    </scenes>'));
	return head.replace(/initialViewController="[^"]*"/, '') + scenes.join('') + tail;
}

module.exports = { build };
if (require.main === module) fs.writeFileSync(process.argv[2], build());
