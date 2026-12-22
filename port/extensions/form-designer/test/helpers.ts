import { createSession } from '../session.js';
import { languageOf } from '../lib/code/index.js';
import { applyEdits } from '../lib/util.js';

/** A session over files in memory; `files` holds the current texts. */
export function workspace(path: string, texts: Record<string, string>) {
	const files = { ...texts };
	const posted: any[] = [], infos: string[] = [], opened: { path: string; offset?: number }[] = [];
	const state = { version: 1, applied: 0, standIns: {} as Record<string, string>, bases: new Map<string, string>() };
	const session = createSession({
		path, getText: () => files[path], getVersion: () => state.version, post: (message: any) => posted.push(message),
		apply: async (doc: any[], code: any[]) => {
			files[path] = applyEdits(files[path], doc);
			for (const file of new Set(code.map(edit => edit.path))) files[file] = applyEdits(files[file], code.filter(edit => edit.path === file));
			state.version++;
			state.applied++;
			session.documentChanged();
			return true;
		},
		loadCode: async (form: any) => languageOf(form).candidates(path, form).flatMap((candidate: any) => {
			const file = typeof candidate === 'string' ? candidate : Object.keys(files).find(name => name.endsWith(`/${candidate.java.replaceAll('.', '/')}.java`));
			return file && file in files ? [{ path: file, text: files[file] }] : [];
		}),
		loadBases: async () => state.bases, standIns: () => state.standIns, setStandIn: (cls: string, look?: string) => { if (look) state.standIns[cls] = look; else delete state.standIns[cls]; },
		openCode: (file: string, offset?: number) => { opened.push({ path: file, offset }); }, openText() {}, showInfo: (message: string) => infos.push(message),
	});
	const send = (message: any) => session.onMessage(message);
	const view = () => posted.findLast(message => message.type === 'form');
	const node = (name: string) => view().nodes.find((item: any) => item.name === name);
	return { files, posted, infos, opened, state, session, send, view, node };
}
