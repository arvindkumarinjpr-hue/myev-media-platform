import { Controller, Get, HttpCode, HttpStatus, Param, Post, Req } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { Request } from "express";
import { isLiveSession } from "../../common/guards/session.guard";
import { PrismaService } from "../../prisma/prisma.service";
import type { AccessTokenPayload } from "../auth/access-token.payload";
import { InvitationsService } from "./invitations.service";

/**
 * Deliberately unauthenticated at the route level — GET is a public
 * preview (token itself is the credential), and POST /accept must work
 * for a brand-new invitee with no session at all. Where a session exists,
 * it's read best-effort (a missing/invalid Authorization header is not an
 * error here — it just means "no session," one of the two valid states
 * InvitationsService.accept() branches on).
 */
@Controller("api/v1/invitations")
export class InvitationsPublicController {
  constructor(
    private readonly invitationsService: InvitationsService,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  @Get(":token")
  async preview(@Param("token") token: string) {
    const preview = await this.invitationsService.previewByToken(token);
    return { data: preview };
  }

  @Post(":token/accept")
  @HttpCode(HttpStatus.OK)
  async accept(@Param("token") token: string, @Req() req: Request) {
    const sessionUserPublicId = await this.tryResolveSessionUser(req);
    const result = await this.invitationsService.accept(token, sessionUserPublicId, { ipAddress: req.ip });
    return { data: result };
  }

  /**
   * Audit remediation (re-audit): this used to be a bare signature check,
   * so an access token whose session had been logged out or revoked (or
   * whose user had been disabled) still counted as "a session" here for up
   * to its full 15-minute lifetime — the one route where SessionGuard's
   * revocation check did not apply. The same live-session lookup the guard
   * performs now runs here. A token that fails it is treated exactly like
   * a missing/invalid one ("no session"), preserving this route's
   * token-optional behaviour.
   */
  private async tryResolveSessionUser(req: Request): Promise<string | null> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return null;
    let payload: AccessTokenPayload;
    try {
      payload = this.jwtService.verify<AccessTokenPayload>(header.slice("Bearer ".length));
    } catch {
      return null;
    }
    return (await isLiveSession(this.prisma, payload)) ? payload.sub : null;
  }
}
