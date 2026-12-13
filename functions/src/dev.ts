/**
 * LOCAL TESTING ONLY (not deployed: index.ts doesn't use this file).
 * Runs the same Express app as a plain Node server at http://localhost:3000, so the OAuth
 * discovery files are at the root of the domain, as on the deployed run.app URL.
 *
 * Without Google credentials on this PC, sign-in and the tool list work, but tools that read
 * Firestore fail. They are tested after deployment.
 *
 *   npm run dev      then point MCP Inspector at http://localhost:3000/mcp
 */
import { randomBytes } from "node:crypto";

process.env.GOOGLE_CLOUD_PROJECT ??= "jonkerbudget"; // lets firebase-admin verify Firebase ID tokens
process.env.MCP_JWT_SECRET ??= randomBytes(32).toString("hex"); // fresh secret per run

// Without Google credentials, Firestore fails in the background. Log it instead of crashing.
process.on("unhandledRejection", (err) => console.warn("  (no Google credentials locally):", (err as Error)?.message));

import express from "express";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { app } = require("./app.js") as typeof import("./app.js"); // loaded after the env is set

// Print every request with its result, to watch the OAuth + MCP steps happen.
const dev = express();
dev.use((req, res, next) => {
    res.on("finish", () => {
        const method = req.body?.method ?? "";
        console.log(`${res.statusCode}  ${req.method.padEnd(4)} ${req.originalUrl.split("?")[0]}  ${method}`);
    });
    next();
});
dev.use(app);

const port = Number(process.env.PORT ?? 3000);
dev.listen(port, () => console.log(`MCP dev server: http://localhost:${port}/mcp`));
