import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService, TokenExpiredError } from "@nestjs/jwt";
import type { Request } from "express";
import type { AccessTokenPayload } from "../../modules/auth/access-token.payload";
import { PrismaService } from "../../prisma/prisma.service";

export interface AuthenticatedRequest extends Request {
  user: AccessTokenPayload;
}

/**
 * Authenticated-session check — distinct from permission-based
 * authorization (PermissionGuard). Every Module 1B.1 endpoint that
 * requires a caller to be logged in uses this guard; none of them require
 * a specific permission, since nothing in 1B.1 is workspace-scoped yet
 * (Module 1B.1 Engineering Plan §8).
 */
/** Session states whose access tokens are still honoured: the live session, and one that was merely rotated by a refresh (its access token stays valid until its own short expiry). */
const HONOURED_SESSION_STATUSES = new Set(["ACTIVE", "ROTATED"]);

/**
 * Authenticates a request from its Bearer access token.
 *
 * Audit remediation: verifying the JWT signature alone meant a token kept
 * working for its full lifetime after the user logged out, was disabled,
 * had their sessions revoked by a password reset, or after refresh-token
 * reuse detection revoked the whole family. The token's own session (and
 * its user) is now checked on every request, so revocation is immediate.
 * One indexed primary-key-style lookup per request.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      throw new UnauthorizedException({ code: "AUTH_TOKEN_INVALID", message: "Missing or malformed Authorization header." });
    }
    const token = header.slice("Bearer ".length);
    let payload: AccessTokenPayload;
    try {
      payload = this.jwtService.verify<AccessTokenPayload>(token);
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw new UnauthorizedException({ code: "AUTH_TOKEN_EXPIRED", message: "Access token has expired." });
      }
      throw new UnauthorizedException({ code: "AUTH_TOKEN_INVALID", message: "Access token is invalid." });
    }

    const session =
      typeof payload.sessionId === "string"
        ? await this.prisma.userSession.findUnique({ where: { publicId: payload.sessionId }, select: { status: true, user: { select: { publicId: true, status: true } } } }).catch(() => null)
        : null;
    if (!session || !HONOURED_SESSION_STATUSES.has(session.status) || session.user.status !== "ACTIVE" || session.user.publicId !== payload.sub) {
      // Same code the client already handles for a dead token; it will try
      // one refresh, which fails for a revoked family and lands on /login.
      throw new UnauthorizedException({ code: "AUTH_TOKEN_INVALID", message: "This session is no longer valid. Please sign in again." });
    }

    (request as AuthenticatedRequest).user = payload;
    return true;
  }
}
