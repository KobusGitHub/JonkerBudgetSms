import { createHash, createHmac } from "node:crypto";
import { SignJWT, jwtVerify, JWTPayload } from "jose";

/**
 * Stateless tokens: everything the OAuth server needs to remember is put
 * INSIDE a token signed with MCP_JWT_SECRET. Only this server knows the secret,
 * so only it can create a valid token, and any change to a token breaks the signature.
 * Nothing is stored in Firestore.
 *
 * The `typ` claim says what a token is for. Each check requires the expected typ,
 * so (for example) a login code can never be used as an access token.
 */
export type TokenType = "client" | "pending" | "code" | "access" | "refresh";

function key(): Uint8Array {
    const secret = process.env.MCP_JWT_SECRET;
    if (!secret || secret.length < 32) {
        throw new Error("MCP_JWT_SECRET is not set (or shorter than 32 characters)");
    }
    return new TextEncoder().encode(secret);
}

export async function signToken(typ: TokenType, claims: JWTPayload, expiresIn?: string): Promise<string> {
    let jwt = new SignJWT({ ...claims, typ }).setProtectedHeader({ alg: "HS256" }).setIssuedAt();
    if (expiresIn) jwt = jwt.setExpirationTime(expiresIn);
    return jwt.sign(key());
}

/** Returns the claims, or throws if the token is forged, expired or of another type. */
export async function verifyToken<T>(typ: TokenType, token: string): Promise<T & JWTPayload> {
    const { payload } = await jwtVerify(token, key(), { algorithms: ["HS256"] });
    if (payload.typ !== typ) throw new Error(`Expected a ${typ} token`);
    return payload as unknown as T & JWTPayload;
}

/** Short fingerprint of a client_id (client_ids are long), stored inside codes and tokens. */
export const clientFingerprint = (clientId: string) =>
    createHash("sha256").update(clientId).digest("base64url").slice(0, 22);

/** Client secret for a confidential client: derived from its client_id, so it doesn't need storing. */
export const deriveClientSecret = (clientId: string) =>
    createHmac("sha256", key()).update(`client-secret:${clientId}`).digest("base64url");
