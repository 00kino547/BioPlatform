import jwt from "jsonwebtoken";
import { getEnv } from "../config/env.js";

export interface JwtPayload {
  userId: string;
  purpose?: "auth" | "twofactor" | "unlock" | "oauth_signup" | "email_verify" | "invite_claim" | "download" | "client" | "broadcast_unsubscribe" | "newsletter_unsubscribe" | "product_download" | "product_purchase";
  av?: number;
  iat?: number;
  exp?: number;
  // Custom properties for specific token types
  profileId?: string;
  email?: string;
  purchaseId?: string;
  orderId?: string;
}

function getCurrentSecret(): string {
  return getEnv().JWT_SECRET;
}

function getOldSecret(): string | undefined {
  return getEnv().JWT_SECRET_OLD;
}

/**
 * Sign a JWT with the current secret.
 * Always uses the current (primary) secret.
 */
export function signJwt(
  payload: object | string,
  options?: jwt.SignOptions
): string {
  return jwt.sign(payload, getCurrentSecret(), options);
}

/**
 * Verify a JWT, accepting tokens signed with either the current or previous secret.
 * Returns the decoded payload or throws if invalid.
 * This enables zero-downtime key rotation: deploy with JWT_SECRET_OLD set to the
 * previous secret, wait for all old tokens to expire, then remove JWT_SECRET_OLD.
 */
export function verifyJwt(token: string): JwtPayload {
  const currentSecret = getCurrentSecret();
  const oldSecret = getOldSecret();
  // Pin HS256: every token this app issues is HS256 (jsonwebtoken's default),
  // so reject any other alg header outright instead of letting the token
  // negotiate. Expiry (exp) is validated by jsonwebtoken on every verify.
  const verifyOptions: jwt.VerifyOptions = { algorithms: ["HS256"] };

  try {
    return jwt.verify(token, currentSecret, verifyOptions) as JwtPayload;
  } catch (currentErr) {
    if (oldSecret) {
      try {
        return jwt.verify(token, oldSecret, verifyOptions) as JwtPayload;
      } catch {
        // Both secrets failed - throw the original error
        throw currentErr;
      }
    }
    throw currentErr;
  }
}

/**
 * Verify a JWT with a specific purpose check.
 */
export function verifyJwtWithPurpose(token: string, expectedPurpose: JwtPayload["purpose"]): JwtPayload {
  const payload = verifyJwt(token);
  if (payload.purpose !== expectedPurpose) {
    throw new Error(`Invalid token purpose: expected ${expectedPurpose}, got ${payload.purpose}`);
  }
  return payload;
}