import { websiteWebhook } from '$lib/server/employeeSync.js';

/**
 * POST /api/website-webhook — the website telling the Portal that something of its changed.
 * Bearer EMPLOYEE_FEED_KEY; { "type": "employees" } reads the employee feed again
 * (src/lib/server/employeeSync.js). Public route: the key is its protection (access.js).
 */
export const POST = ({ request, platform }) => websiteWebhook(request, platform);
