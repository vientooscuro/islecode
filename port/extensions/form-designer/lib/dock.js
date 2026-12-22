'use strict';
// Aligned and docked controls take their edges from the container in a fixed order: by side for the VCL and FireMonkey
// (Vcl.Controls `TWinControl.AlignControls`), from the back to the front for Windows Forms (`DefaultLayout`).
const SIDE = {
	alTop: 'top', alBottom: 'bottom', alLeft: 'left', alRight: 'right', alClient: 'fill',
	Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right', Client: 'fill', Fill: 'fill', Contents: 'all', Center: 'center',
	MostTop: 'top', MostBottom: 'bottom', MostLeft: 'left', MostRight: 'right', VertCenter: 'vcenter', HorzCenter: 'hcenter', Horizontal: 'horizontal', Vertical: 'vertical',
};
const PASSES = [['MostTop', 'MostBottom', 'MostLeft', 'MostRight'], ['alTop', 'Top'], ['alBottom', 'Bottom'], ['alLeft', 'Left'], ['alRight', 'Right'], ['alClient', 'Client', 'Contents', 'Center', 'VertCenter', 'HorzCenter', 'Horizontal', 'Vertical']];

function dock(kids, client, toolkit) {
	const out = {};
	const room = { ...client };
	const put = kid => {
		const side = SIDE[kid.dock];
		const { l = 0, t = 0, r = 0, b = 0 } = kid.margin ?? {};
		const frame = { x: kid.x, y: kid.y, w: kid.w, h: kid.h };
		const across = () => { frame.x = room.x + l; frame.w = Math.max(0, room.w - l - r); };
		const down = () => { frame.y = room.y + t; frame.h = Math.max(0, room.h - t - b); };
		if (side === 'top') { across(); frame.y = room.y + t; const used = kid.h + t + b; room.y += used; room.h -= used; }
		else if (side === 'bottom') { across(); frame.y = room.y + room.h - kid.h - b; room.h -= kid.h + t + b; }
		else if (side === 'left') { down(); frame.x = room.x + l; const used = kid.w + l + r; room.x += used; room.w -= used; }
		else if (side === 'right') { down(); frame.x = room.x + room.w - kid.w - r; room.w -= kid.w + l + r; }
		else if (side === 'fill') { across(); down(); }
		else if (side === 'all') Object.assign(frame, { x: client.x + l, y: client.y + t, w: client.w - l - r, h: client.h - t - b });
		else {
			if (side === 'horizontal' || side === 'vcenter') across();
			if (side === 'vertical' || side === 'hcenter') down();
			if (side === 'center' || side === 'hcenter') frame.x = room.x + (room.w - kid.w) / 2;
			if (side === 'center' || side === 'vcenter') frame.y = room.y + (room.h - kid.h) / 2;
		}
		out[kid.id] = frame;
	};
	for (const kid of kids) if (!kid.dock || !SIDE[kid.dock]) out[kid.id] = { x: kid.x, y: kid.y, w: kid.w, h: kid.h };
	const docked = kids.filter(kid => SIDE[kid.dock]);
	if (toolkit === 'winforms') {
		// Fill takes what the others leave only when it is in front of them, as at run time.
		for (const kid of [...docked].reverse()) put(kid);
		return out;
	}
	for (const pass of PASSES) {
		const some = docked.filter(kid => pass.includes(kid.dock));
		const key = { top: kid => kid.y, bottom: kid => -(kid.y + kid.h), left: kid => kid.x, right: kid => -(kid.x + kid.w) }[SIDE[pass[0]]];
		if (key) some.sort((a, b) => key(a) - key(b));
		some.forEach(put);
	}
	return out;
}

module.exports = { dock };
