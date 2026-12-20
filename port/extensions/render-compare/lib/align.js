'use strict';
// Time alignment of two videos. A is the timeline: each of its frames is paired with the frame of B nearest to it
// in presentation time (an earlier one on a tie), both measured from their own first frame, as ffmpeg's framesync does
// with ts_sync_mode=nearest. Frames of A after the end of B have no pair (framesync's shortest=1).

const EPSILON = 1e-6;

function frameInterval(times) {
	if (times.length < 2) return 0;
	const steps = [];
	for (let i = 1; i < times.length; i++) steps.push(times[i] - times[i - 1]);
	steps.sort((x, y) => x - y);
	return steps[Math.floor(steps.length / 2)];
}

const rate = interval => (interval > 0 ? Math.round(1000 / interval) / 1000 : 0);
const seconds = value => `${Math.round(value * 1000) / 1000} s`;

/**
 * Returns { pairs: [[indexA, indexB]], rateA, rateB, durationA, durationB, unpairedA, unusedB, repeatedB, notes }.
 * `timesA` and `timesB` are presentation times in seconds, in order.
 */
function alignFrames(timesA, timesB) {
	const notes = [];
	if (!timesA.length || !timesB.length) {
		return { pairs: [], rateA: 0, rateB: 0, durationA: 0, durationB: 0, unpairedA: timesA.length, unusedB: timesB.length, repeatedB: 0, notes: ['A video has no frames.'] };
	}
	const a = timesA.map(time => time - timesA[0]);
	const b = timesB.map(time => time - timesB[0]);
	const intervalA = frameInterval(a), intervalB = frameInterval(b);
	// A video lasts until its last frame has been shown for one frame interval.
	const durationA = a[a.length - 1] + (intervalA || intervalB), durationB = b[b.length - 1] + (intervalB || intervalA);
	const pairs = [];
	const uses = new Uint32Array(b.length);
	let j = 0;
	for (let i = 0; i < a.length; i++) {
		const time = a[i];
		if (time >= durationB - EPSILON) break;
		while (j + 1 < b.length && Math.abs(b[j + 1] - time) < Math.abs(b[j] - time) - EPSILON) j++;
		pairs.push([i, j]);
		uses[j]++;
	}
	const unpairedA = a.length - pairs.length;
	let unusedB = 0, repeatedB = 0;
	for (const count of uses) {
		if (count === 0) unusedB++;
		else repeatedB += count - 1;
	}
	const rateA = rate(intervalA), rateB = rate(intervalB);
	if (Math.abs(timesA[0] - timesB[0]) > EPSILON) notes.push(`The first frames are at ${seconds(timesA[0])} and ${seconds(timesB[0])}: times count from each video's first frame.`);
	if (Math.abs(intervalA - intervalB) > EPSILON) notes.push(`Frame rates differ: A ${rateA} fps, B ${rateB} fps. Frames are paired by presentation time.`);
	if (a.length !== b.length) notes.push(`Frame counts differ: A ${a.length}, B ${b.length}.`);
	if (Math.abs(durationA - durationB) > EPSILON) notes.push(`Durations differ: A ${seconds(durationA)}, B ${seconds(durationB)}.`);
	if (unpairedA) notes.push(`${unpairedA} frame${unpairedA === 1 ? '' : 's'} of A after the end of B ${unpairedA === 1 ? 'is' : 'are'} not compared.`);
	if (unusedB) notes.push(`${unusedB} frame${unusedB === 1 ? '' : 's'} of B ${unusedB === 1 ? 'is' : 'are'} paired with no frame of A.`);
	if (repeatedB) notes.push(`${repeatedB} frame${repeatedB === 1 ? '' : 's'} of B ${repeatedB === 1 ? 'is' : 'are'} paired twice or more.`);
	return { pairs, rateA, rateB, durationA, durationB, unpairedA, unusedB, repeatedB, notes };
}

module.exports = { alignFrames, frameInterval };
