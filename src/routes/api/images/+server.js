import { json, error } from '@sveltejs/kit';
import { addImage } from '$lib/db.js';
import { verifySession } from '$lib/auth.js';
import { warmImageWidths } from '$lib/server/imageCdn.js';
import { assertVariantUpload, imageExt, imageType, sourceKeyOf } from '$lib/server/uploads.js';

async function checkAuth(cookies, platform) {
	const token = cookies.get('session');
	const secret = platform?.env?.APP_SECRET ?? 'dev-secret';
	return verifySession(token ?? '', secret);
}

/** POST /api/images — upload an image to R2 */
export async function POST({ request, cookies, platform }) {
	if (!(await checkAuth(cookies, platform))) error(401, 'Unauthorized');

	const db = platform?.env?.DB;
	const bucket = platform?.env?.IMAGES;
	if (!db || !bucket) error(500, 'Storage unavailable');

	const formData = await request.formData();
	const file = formData.get('file');
	const sheetId = formData.get('sheetId')?.toString();
	// 'box' (3D) | 'box_flat' | 'grid'/'people_playing' | 'content' | 'context'
	const type = formData.get('type')?.toString() ?? 'grid';
	const order = parseInt(formData.get('order')?.toString() ?? '0');

	if (!file || typeof file === 'string') error(400, 'No file provided');

	// ── Variant upload (resized copy, no DB change — no sheetId needed) ──
	const variantKey = formData.get('variantKey')?.toString();
	if (variantKey) {
		assertVariantUpload(variantKey, file);
		const buffer = await file.arrayBuffer();
		await bucket.put(variantKey, buffer, {
			httpMetadata: { contentType: file.type }
		});
		return json({ key: variantKey });
	}

	if (!sheetId) error(400, 'No sheetId provided');

	// ── Original upload ───────────────────────────────────────────────────
	if (!/^[A-Za-z0-9-]+$/.test(sheetId)) error(400, 'Invalid sheetId');
	const ext = imageExt(file);
	const imageId = crypto.randomUUID();
	const folder = ['box', 'box_flat', 'content', 'context', 'grid', 'people_playing'].includes(type) ? type : 'grid';
	const r2Key = `${sheetId}/${folder}/${imageId}.${ext}`;

	const buffer = await file.arrayBuffer();
	await bucket.put(r2Key, buffer, {
		httpMetadata: { contentType: file.type || imageType(ext) }
	});
	// Pre-make the shop's image widths (img.spilbraet.dk) in the background.
	warmImageWidths(platform, r2Key);

	// The un-cropped original the cropper started from, kept so the photo can be
	// re-cropped later (the editor's recycle button). Key: <sheet>/source/<imageId>.
	const source = formData.get('source');
	if (source && typeof source !== 'string' && ['box', 'box_flat', 'content'].includes(type)) {
		const srcExt = imageExt(source);
		await bucket.put(sourceKeyOf(r2Key), await source.arrayBuffer(), {
			httpMetadata: { contentType: source.type || imageType(srcExt) }
		});
	}

	if (type === 'box' || type === 'box_flat') {
		const { updateSheet } = await import('$lib/db.js');
		if (type === 'box_flat') {
			await updateSheet(db, sheetId, { box_flat_image_key: r2Key });
		} else {
			// `processed=1` means it came from the new box cropper.
			const processed = formData.get('processed')?.toString() === '1' ? 1 : 0;
			await updateSheet(db, sheetId, { box_image_key: r2Key, box_processed: processed });
		}
	} else {
		// 'content' → webshop content set; 'context' → context photos; anything else → the people-playing grid.
		const imgType = type === 'content' || type === 'context' ? type : 'people_playing';
		await addImage(db, imageId, sheetId, r2Key, order, imgType);
	}

	return json({ id: imageId, key: r2Key });
}
