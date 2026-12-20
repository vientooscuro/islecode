import { EventEmitter } from 'node:events';

/** What one recorded gh call prints: stdout in chunks, stderr, its exit code, or a spawn error such as ENOENT. */
export type Answer = { stdout?: string | (string | Buffer)[]; stderr?: string; code?: number; error?: NodeJS.ErrnoException };

/** A child_process.spawn that answers from `answer(args)` and records each call. */
export function fakeSpawn(answer: (args: string[]) => Answer) {
	const calls: { file: string; args: string[]; env: Record<string, string> }[] = [];
	let killed = 0;
	const spawn = (file: string, args: string[], options: any) => {
		calls.push({ file, args, env: options.env });
		const child: any = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		let dead = false;
		child.kill = () => {
			killed++;
			dead = true;
			setTimeout(() => child.emit('close', null), 0);
		};
		const reply = answer(args);
		setTimeout(() => {
			if (reply.error) {
				child.emit('error', reply.error);
				return;
			}
			const chunks = typeof reply.stdout === 'string' ? [reply.stdout] : (reply.stdout ?? []);
			for (const chunk of chunks) {
				if (dead) {
					return;
				}
				child.stdout.emit('data', typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
			}
			if (reply.stderr) {
				child.stderr.emit('data', Buffer.from(reply.stderr));
			}
			if (!dead) {
				child.emit('close', reply.code ?? 0);
			}
		}, 0);
		return child;
	};
	return { spawn, calls, killed: () => killed };
}

export const enoent = () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;
export const SIGNED_OUT = { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n' };
export const RATE_LIMITED = { code: 1, stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)\n' };
