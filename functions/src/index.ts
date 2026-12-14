import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { app } from "./app.js";

/**
 * The secret that signs every OAuth token. It lives in Google Secret Manager, not in code.
 * Create it once with: firebase functions:secrets:set MCP_JWT_SECRET
 * Changing it signs everyone out of the Claude connector.
 */
const MCP_JWT_SECRET = defineSecret("MCP_JWT_SECRET");

/**
 * The Cloud Function entry point. Firebase hands every HTTP request to the Express app.
 * Use the function's own run.app URL (not cloudfunctions.net): the OAuth discovery files
 * must be at the root of the domain (/.well-known/...).
 */
export const mcp = onRequest(
    {
        region: "us-central1", // next to Firestore (nam5)
        secrets: [MCP_JWT_SECRET],
        maxInstances: 3,       // personal app: caps cost if something goes wrong
        // Public. Stated explicitly so every deploy switches the server back on
        // after budgetGuard has made it internal-only.
        ingressSettings: "ALLOW_ALL",
    },
    app
);

/** Cost kill switch: turns `mcp` off when the monthly budget is reached. */
export { budgetGuard } from "./budgetGuard.js";
