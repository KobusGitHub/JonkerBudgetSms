import express, { NextFunction, Request, RequestHandler, Response } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { buildMcpServer } from "./mcpServer.js";
import { createProvider, loginCompleteRouter } from "./oauth.js";

/**
 * The HTTP side. Routes:
 *   /.well-known/oauth-protected-resource/mcp  "this server needs sign-in; the login server is <base>"   (SDK)
 *   /.well-known/oauth-authorization-server    "the endpoints are /authorize, /token, /register"       (SDK)
 *   /register, /authorize, /token              the OAuth flow                                           (SDK + our provider)
 *   /login/complete                            our login page posts here                                (ours)
 *   /mcp                                       MCP itself, only with a valid Bearer token
 */
export const app = express();
app.set("trust proxy", 1); // Cloud Run sits behind one Google proxy: use the real client IP for rate limits
app.use(express.json());

/**
 * The public base URL (e.g. https://mcp-xxxx.a.run.app) is taken from the request itself, so the
 * same code works locally and when deployed without configuring the URL anywhere.
 * The OAuth routes are built once per base URL and reused.
 */
const routersByBase = new Map<string, { auth: RequestHandler; bearer: RequestHandler }>();

function baseUrlOf(req: Request): string {
    const host = req.get("host") ?? "localhost";
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    return `${local ? "http" : "https"}://${host}`;
}

function routersFor(req: Request) {
    const base = baseUrlOf(req);
    let r = routersByBase.get(base);
    if (!r) {
        if (routersByBase.size >= 10) routersByBase.clear(); // only ever a couple of real hostnames
        const mcpUrl = new URL("/mcp", base);
        const provider = createProvider(mcpUrl);
        // The SDK rate-limits sign-in endpoints. These are built on the first request (once the
        // base URL is known), which the rate-limit library warns about. That's intended here.
        const rateLimit = { validate: { creationStack: false } };
        r = {
            auth: mcpAuthRouter({
                provider,
                issuerUrl: new URL(base),
                resourceServerUrl: mcpUrl,
                resourceName: "JonkerBudget",
                clientRegistrationOptions: { clientIdGeneration: false, rateLimit }, // our store makes the client_id
                authorizationOptions: { rateLimit },
                tokenOptions: { rateLimit },
            }),
            bearer: requireBearerAuth({
                verifier: provider,
                expectedResource: mcpUrl,
                // On a 401, tells Claude where to start the sign-in (step 1 of the flow)
                resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
            }),
        };
        routersByBase.set(base, r);
    }
    return r;
}

app.use((req: Request, res: Response, next: NextFunction) => routersFor(req).auth(req, res, next));
app.use(loginCompleteRouter());

// /mcp is called by Claude's servers, but browser-based tools (like the Inspector) need CORS too.
const mcpCors = cors({ exposedHeaders: ["WWW-Authenticate", "Mcp-Session-Id"] });
const mcpAuth = (req: Request, res: Response, next: NextFunction) => routersFor(req).bearer(req, res, next);

/**
 * POST /mcp: the Streamable HTTP endpoint.
 * Stateless: a fresh MCP server per request, built for the user in the access token.
 */
app.post("/mcp", mcpCors, mcpAuth, async (req: Request, res: Response) => {
    // Set by requireBearerAuth from our verifyAccessToken: the ONLY source of the user's identity.
    const uid = req.auth?.extra?.uid as string | undefined;
    const email = req.auth?.extra?.email as string | undefined;
    if (!uid) {
        res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Not signed in" }, id: null });
        return;
    }

    const server = buildMcpServer({ uid, email });
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true,      // reply with plain JSON instead of an SSE stream
    });

    res.on("close", () => {
        transport.close();
        server.close();
    });

    try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    } catch (err) {
        console.error("MCP request failed", err);
        if (!res.headersSent) {
            res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
        }
    }
});

// GET (server-pushed streams) and DELETE (end session) only matter for stateful servers.
const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed (stateless server)" },
        id: null,
    });
};
app.options("/mcp", mcpCors);
app.get("/mcp", mcpCors, methodNotAllowed);
app.delete("/mcp", mcpCors, methodNotAllowed);
