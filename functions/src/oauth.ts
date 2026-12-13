import express, { Request, Response, Router } from "express";
import { getAuth } from "firebase-admin/auth";
import { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { clientFingerprint, deriveClientSecret, signToken, verifyToken } from "./tokens.js";
import "./budget.js"; // makes sure firebase-admin is initialised

const ACCESS_TOKEN_LIFETIME_SECONDS = 60 * 60;   // 1 hour
const REFRESH_TOKEN_LIFETIME = "30d";

/**
 * Who may receive login codes. Anyone can register a client (that's how Dynamic Client Registration
 * works), so without this list someone could register a client with THEIR OWN redirect address, send
 * you the login link, and receive your code. Only Claude and local testing tools are allowed.
 */
function isAllowedRedirect(uri: string): boolean {
    let u: URL;
    try { u = new URL(uri); } catch { return false; }
    if (u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.hostname)) return true;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)) return true; // MCP Inspector
    return false;
}

/**
 * Client registry without a database: the client_id IS a signed token holding the client's
 * registration details. When it comes back, a valid signature proves we issued it.
 */
const clientsStore: OAuthRegisteredClientsStore = {
    async registerClient(client) {
        const bad = client.redirect_uris.find(u => !isAllowedRedirect(u));
        if (bad) throw new InvalidClientMetadataError(`redirect_uri not allowed: ${bad}`);

        const issuedAt = Math.floor(Date.now() / 1000);
        const { client_secret: _ignored, client_secret_expires_at: _ignored2, ...metadata } = client;
        const client_id = await signToken("client", { m: metadata });
        const isPublic = metadata.token_endpoint_auth_method === "none";
        return {
            ...metadata,
            client_id,
            client_id_issued_at: issuedAt,
            ...(isPublic ? {} : { client_secret: deriveClientSecret(client_id), client_secret_expires_at: 0 }),
        };
    },

    async getClient(clientId) {
        try {
            const { m } = await verifyToken<{ m: Omit<OAuthClientInformationFull, "client_id"> }>("client", clientId);
            const isPublic = m.token_endpoint_auth_method === "none";
            return {
                ...m,
                client_id: clientId,
                ...(isPublic ? {} : { client_secret: deriveClientSecret(clientId), client_secret_expires_at: 0 }),
            };
        } catch {
            return undefined; // unknown / forged client_id
        }
    },
};

interface PendingLogin { cid: string; redirectUri: string; challenge: string; state?: string; resource?: string; }
interface CodeClaims { sub: string; email?: string; cid: string; challenge: string; redirectUri: string; resource?: string; }
interface UserTokenClaims { sub: string; email?: string; cid: string; aud: string; exp: number; iat: number; }

export function createProvider(resourceUrl: URL): OAuthServerProvider {
    const resource = resourceUrl.href;

    async function issueTokens(uid: string, email: string | undefined, cid: string): Promise<OAuthTokens> {
        const claims = { sub: uid, email, cid, aud: resource };
        return {
            access_token: await signToken("access", claims, `${ACCESS_TOKEN_LIFETIME_SECONDS}s`),
            token_type: "bearer",
            expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
            refresh_token: await signToken("refresh", claims, REFRESH_TOKEN_LIFETIME),
        };
    }

    return {
        clientsStore,

        /** Step 4a: show the login page. The request details travel along in a signed "pending" token. */
        async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
            const pending = await signToken("pending", {
                cid: clientFingerprint(client.client_id),
                redirectUri: params.redirectUri,
                challenge: params.codeChallenge,
                state: params.state,
                resource: params.resource?.href,
            } satisfies PendingLogin, "15m");
            res.status(200).type("html").send(loginPage(pending, client.client_name, new URL(params.redirectUri).host));
        },

        /** Step 5: the SDK checks PKCE with this: does sha256(code_verifier) match the stored challenge? */
        async challengeForAuthorizationCode(client, code) {
            const c = await readCode(client, code);
            return c.challenge;
        },

        /** Step 5: swap a login code for tokens. */
        async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
            const c = await readCode(client, code);
            if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
            return issueTokens(c.sub, c.email, c.cid);
        },

        /** After an hour Claude uses the refresh token. We check the Firebase user is still allowed in. */
        async exchangeRefreshToken(client, refreshToken) {
            let t: UserTokenClaims;
            try {
                t = await verifyToken<UserTokenClaims>("refresh", refreshToken);
            } catch {
                throw new InvalidGrantError("Invalid or expired refresh token");
            }
            if (t.cid !== clientFingerprint(client.client_id) || t.aud !== resource) {
                throw new InvalidGrantError("Refresh token was not issued to this client");
            }
            // Disabling the user, or "revoke refresh tokens" in Firebase Auth, cuts Claude off too.
            const user = await getAuth().getUser(t.sub).catch(() => null);
            const validAfter = user?.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) / 1000 : 0;
            if (!user || user.disabled || t.iat < validAfter) throw new InvalidGrantError("User access revoked");
            return issueTokens(t.sub, t.email, t.cid);
        },

        /** Every /mcp call: is this a valid access token for THIS server? Which user is it? */
        async verifyAccessToken(token: string): Promise<AuthInfo> {
            let t: UserTokenClaims;
            try {
                t = await verifyToken<UserTokenClaims>("access", token);
            } catch {
                throw new InvalidTokenError("Invalid or expired access token");
            }
            return {
                token,
                clientId: t.cid,
                scopes: [],
                expiresAt: t.exp,
                resource: new URL(t.aud),
                extra: { uid: t.sub, email: t.email },
            };
        },
    };

    async function readCode(client: OAuthClientInformationFull, code: string): Promise<CodeClaims> {
        let c: CodeClaims;
        try {
            c = await verifyToken<CodeClaims>("code", code);
        } catch {
            throw new InvalidGrantError("Invalid or expired authorization code");
        }
        if (c.cid !== clientFingerprint(client.client_id)) {
            throw new InvalidGrantError("Code was issued to another client");
        }
        return c;
    }
}

/**
 * Step 4b: the login page posts here with a Firebase ID token (proof the password was right)
 * and the pending token. We send the browser back to Claude with a short-lived login code.
 */
export function loginCompleteRouter(): Router {
    const router = express.Router();
    router.post("/login/complete", express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
        try {
            const p = await verifyToken<PendingLogin>("pending", String(req.body.pending ?? ""));
            // Firebase checks the ID token's signature, expiry and project for us.
            const user = await getAuth().verifyIdToken(String(req.body.idToken ?? ""));

            const code = await signToken("code", {
                sub: user.uid,
                email: user.email,
                cid: p.cid,
                challenge: p.challenge,
                redirectUri: p.redirectUri,
                resource: p.resource,
            } satisfies CodeClaims, "5m");

            const back = new URL(p.redirectUri);
            back.searchParams.set("code", code);
            if (p.state) back.searchParams.set("state", p.state);
            res.redirect(302, back.href);
        } catch (err) {
            console.warn("Login completion failed", err);
            res.status(400).type("html").send("<p>Sign-in failed or took too long. Please close this window and connect again from Claude.</p>");
        }
    });
    return router;
}

const escapeHtml = (s: string) =>
    s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** The same public web config the app uses (src/config/FirebaseConfig.ts). It is not a secret. */
const FIREBASE_WEB_CONFIG = {
    apiKey: "AIzaSyCU8SySilmmhCxwyu9SPLZaMwYL4ajE2mg",
    authDomain: "jonkerbudget.firebaseapp.com",
    projectId: "jonkerbudget",
    appId: "1:12474196481:web:2ed142459eb56e07b89600",
};

function loginPage(pending: string, clientName: string | undefined, redirectHost: string): string {
    const who = escapeHtml(clientName || "An app");
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to JonkerBudget</title>
<style>
  body{font-family:system-ui,sans-serif;background:#f4f5f8;display:flex;justify-content:center;padding:40px 16px;margin:0}
  .card{background:#fff;max-width:380px;width:100%;padding:28px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
  h1{font-size:20px;margin:0 0 8px} p{color:#555;font-size:14px;line-height:1.4}
  label{display:block;font-size:13px;margin:14px 0 4px;color:#333}
  input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #ccc;border-radius:8px;font-size:15px}
  button{width:100%;margin-top:20px;padding:12px;border:0;border-radius:8px;background:#3880ff;color:#fff;font-size:15px;cursor:pointer}
  button:disabled{opacity:.6} .err{color:#c62828;font-size:13px;min-height:18px;margin-top:10px}
  .who{background:#f0f4ff;padding:10px;border-radius:8px;font-size:13px}
</style></head>
<body><div class="card">
  <h1>Connect to JonkerBudget</h1>
  <p class="who"><strong>${who}</strong> wants <strong>read-only</strong> access to your budget.<br>
     You will be sent back to <strong>${escapeHtml(redirectHost)}</strong>.</p>
  <form id="f">
    <label for="email">Email</label><input id="email" type="email" autocomplete="username" required>
    <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required>
    <button id="btn" type="submit">Sign in and allow</button>
    <div class="err" id="err"></div>
  </form>
  <form id="done" method="post" action="login/complete" hidden>
    <input type="hidden" name="pending" value="${escapeHtml(pending)}">
    <input type="hidden" name="idToken" id="idToken">
  </form>
</div>
<script type="module">
  import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
  import { getAuth, signInWithEmailAndPassword, inMemoryPersistence, setPersistence }
    from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
  const auth = getAuth(initializeApp(${JSON.stringify(FIREBASE_WEB_CONFIG)}));
  await setPersistence(auth, inMemoryPersistence); // don't stay signed in on this page
  const btn = document.getElementById("btn"), err = document.getElementById("err");
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault(); btn.disabled = true; err.textContent = "";
    try {
      const cred = await signInWithEmailAndPassword(auth,
        document.getElementById("email").value.trim(), document.getElementById("password").value);
      document.getElementById("idToken").value = await cred.user.getIdToken();
      document.getElementById("done").submit();
    } catch (ex) {
      err.textContent = "Sign-in failed. Check your email and password.";
      btn.disabled = false;
    }
  });
</script></body></html>`;
}
