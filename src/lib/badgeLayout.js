// Award / press badge placement on a product box — the same rules as the shop
// feed, the website and the Award View export:
//  - badges come newest first (getBadgesForSkus order);
//  - a badge takes its outlet's primary corner if free, else its secondary
//    corner if free; if both are taken it isn't shown (one badge per corner);
//  - offset: only the two pad sides matching the corner apply (% of the box);
//  - size: % of the box width.

export const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

/** @param {any[]} badges newest first → [{ b, corner }] */
export function assignSlots(badges) {
	/** @type {Record<string, boolean>} */
	const occupied = {};
	const placed = [];
	for (const b of badges ?? []) {
		const primary = CORNERS.includes(b.placement) ? b.placement : 'bottom-right';
		const secondary = CORNERS.includes(b.placement_2) ? b.placement_2 : null;
		const corner = !occupied[primary] ? primary : (secondary && !occupied[secondary] ? secondary : null);
		if (!corner) continue;
		occupied[corner] = true;
		placed.push({ b, corner });
	}
	return placed;
}

/**
 * Badges as absolutely-positioned overlays on a square box element.
 * @param {any[]} badges newest first
 * @returns {{ key: string, style: string }[]}
 */
export function badgeOverlays(badges) {
	return assignSlots(badges).map(({ b, corner }) => {
		const size = Number(b.size_pct) || 15;
		const pad = b.pad ?? {};
		const [vy, vx] = corner.split('-');
		const offY = Number(vy === 'top' ? pad.top : pad.bottom) || 0;
		const offX = Number(vx === 'left' ? pad.left : pad.right) || 0;
		return { key: b.image_key, style: `width:${size}%;${vy}:${offY}%;${vx}:${offX}%` };
	});
}
