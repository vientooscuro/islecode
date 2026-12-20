'use strict';
// Samples into frames. A sample with a frame id joins the open frame of that id; up to `maxOpen` frames stay open, so
// the stages of a pipelined frame can still arrive after the next frame has begun. A line with several stages and no
// id is a frame of its own. A single stage without an id joins the current anonymous frame, and a stage that frame
// already has starts the next one. A frame with no new sample for `idleMs` is complete.

class FrameAssembler {
	/** commit({ id, t, stages: Map<stage, ms> }) receives each complete frame. */
	constructor(commit, { maxOpen = 4, idleMs = 300 } = {}) {
		this.commit = commit;
		this.maxOpen = maxOpen;
		this.idleMs = idleMs;
		this.open = new Map();
		this.anonymous = undefined;
	}

	/** The samples of one line or one signpost interval, at time `t`; `now` is when they arrived, for flush. */
	add(samples, t, now = t) {
		if (!samples.length) return;
		const loose = [];
		for (const sample of samples) {
			if (sample.frame === undefined) {
				loose.push(sample);
				continue;
			}
			const id = String(sample.frame);
			let frame = this.open.get(id);
			if (!frame) {
				frame = { id, t, stages: new Map(), updated: now };
				this.open.set(id, frame);
				if (this.open.size > this.maxOpen) this.done(this.open.keys().next().value);
			}
			frame.stages.set(sample.stage, (frame.stages.get(sample.stage) ?? 0) + sample.ms);
			frame.updated = now;
		}
		if (loose.length > 1) {
			this.closeAnonymous();
			const stages = new Map();
			for (const sample of loose) stages.set(sample.stage, (stages.get(sample.stage) ?? 0) + sample.ms);
			this.commit({ id: undefined, t, stages });
		} else if (loose.length === 1) {
			const [sample] = loose;
			if (this.anonymous?.stages.has(sample.stage)) this.closeAnonymous();
			this.anonymous ??= { id: undefined, t, stages: new Map(), updated: now };
			this.anonymous.stages.set(sample.stage, sample.ms);
			this.anonymous.updated = now;
		}
	}

	done(id) {
		const frame = this.open.get(id);
		this.open.delete(id);
		this.commit({ id: frame.id, t: frame.t, stages: frame.stages });
	}

	closeAnonymous() {
		const frame = this.anonymous;
		this.anonymous = undefined;
		if (frame) this.commit({ id: undefined, t: frame.t, stages: frame.stages });
	}

	/** Completes the frames idle since `now - idleMs` or longer; with no `now`, every open frame. */
	flush(now) {
		const idle = frame => now === undefined || frame.updated <= now - this.idleMs;
		for (const [id, frame] of [...this.open]) {
			if (idle(frame)) this.done(id);
		}
		if (this.anonymous && idle(this.anonymous)) this.closeAnonymous();
	}

	get pending() {
		return this.open.size + (this.anonymous ? 1 : 0);
	}

	clear() {
		this.open.clear();
		this.anonymous = undefined;
	}
}

module.exports = { FrameAssembler };
