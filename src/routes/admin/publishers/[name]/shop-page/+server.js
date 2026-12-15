import { redirect } from '@sveltejs/kit';

// The shop page editor moved to Sales → Shop Content; keep old links working.
export const GET = ({ params }) => redirect(308, `/shop-content/${encodeURIComponent(params.name)}`);
