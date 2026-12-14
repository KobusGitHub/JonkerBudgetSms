import { onMessagePublished } from "firebase-functions/v2/pubsub";
import { logger } from "firebase-functions";

/**
 * Cost kill switch for the MCP server.
 *
 * Google Billing publishes the month's running cost for the "jonkerbudget" budget to the
 * Pub/Sub topic below several times a day (the budget is connected to the topic in the console).
 * When the cost reaches the budget amount, this switches the `mcp` function to
 * "internal traffic only". Requests from the internet (Claude included) are then refused by
 * Google's front end before any code runs, so they cost nothing. Nothing else in the project is affected.
 *
 * To switch the MCP server back on:  pnpm run deploy:mcp   (a deploy sets ingress back to ALLOW_ALL)
 */
export const BUDGET_TOPIC = "budget-alerts";
const MCP_FUNCTION = "projects/jonkerbudget/locations/us-central1/functions/mcp";

/** The fields of a Cloud Billing budget notification that we use. */
interface BudgetNotification {
    budgetDisplayName?: string;
    costAmount: number;
    budgetAmount: number;
    currencyCode?: string;
}

/** Access token for this function's own service account, from the Cloud metadata server. */
async function accessToken(): Promise<string> {
    const r = await fetch(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        { headers: { "Metadata-Flavor": "Google" } }
    );
    if (!r.ok) throw new Error(`metadata token request failed: ${r.status}`);
    return ((await r.json()) as { access_token: string }).access_token;
}

async function cloudFunctionsApi(method: string, path: string, body?: unknown) {
    const r = await fetch(`https://cloudfunctions.googleapis.com/v2/${path}`, {
        method,
        headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    });
    const json = await r.json();
    if (!r.ok) throw new Error(`Cloud Functions API ${method} ${r.status}: ${JSON.stringify(json)}`);
    return json;
}

export const budgetGuard = onMessagePublished(
    { topic: BUDGET_TOPIC, region: "us-central1", maxInstances: 1 },
    async (event) => {
        const n = event.data.message.json as BudgetNotification;
        const cost = Number(n.costAmount), budget = Number(n.budgetAmount);
        logger.info("Budget notification", { name: n.budgetDisplayName, cost, budget, currency: n.currencyCode });

        if (!(budget > 0) || !(cost >= budget)) return; // under budget (or malformed message): nothing to do

        const fn = await cloudFunctionsApi("GET", MCP_FUNCTION);
        if (fn.serviceConfig?.ingressSettings === "ALLOW_INTERNAL_ONLY") {
            logger.info("MCP server is already switched off");
            return;
        }

        logger.warn(`Cost ${cost} reached budget ${budget} ${n.currencyCode ?? ""}: switching MCP server to internal-only`);
        await cloudFunctionsApi(
            "PATCH",
            `${MCP_FUNCTION}?updateMask=serviceConfig.ingressSettings`,
            { serviceConfig: { ingressSettings: "ALLOW_INTERNAL_ONLY" } }
        );
        logger.warn("MCP server switched off. Run `pnpm run deploy:mcp` to switch it back on.");
    }
);
