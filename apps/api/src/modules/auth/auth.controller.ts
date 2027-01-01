import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import type { CookieOptions, Request, Response } from "express";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AdaptiveProtectionService } from "../../common/rate-limit/adaptive-protection.service";
import { isInternalPeerAddress } from "../../common/rate-limit/client-address";
import { SessionGuard, type AuthenticatedRequest } from "../../common/guards/session.guard";
import type { AppConfig } from "../../config/configuration";
import { AuthService } from "./auth.service";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ForgotPasswordDto } from "./dto/forgot-password.dto";
import { LoginDto } from "./dto/login.dto";
import { ResetPasswordDto } from "./dto/reset-password.dto";
import { SessionsService } from "./sessions.service";

const REFRESH_COOKIE_NAME = "refresh_token";
const LOGIN_RATE_LIMIT = { limit: 10, windowSeconds: 60 };
const FORGOT_PASSWORD_RATE_LIMIT = { limit: 5, windowSeconds: 60 };
const LOGIN_ACCOUNT_RATE_LIMIT = { limit: 10, windowSeconds: 60 };
const FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT = { limit: 3, windowSeconds: 300 };
// Audit remediation (re-audit): backstop budgets for requests whose peer is
// an internal address (see isInternalPeerAddress) — i.e. the web app's
// server-side proxy with no forwarded client IP, where `req.ip` is the
// SAME value for every user. The tight per-IP limits above applied to that
// one shared bucket let anyone block every login with ten junk requests a
// minute. Sized for a whole user base behind one address, while still
// bounding a flood; per-person protection in that topology comes from the
// per-account limits and the failed-login lockout.
const LOGIN_INTERNAL_PEER_RATE_LIMIT = { limit: 300, windowSeconds: 60 };
const FORGOT_PASSWORD_INTERNAL_PEER_RATE_LIMIT = { limit: 60, windowSeconds: 60 };
// Audit remediation (re-audit): change-password verifies the CURRENT
// password and had no attempt limit at all, so a stolen access token was an
// unthrottled password oracle. Keyed per user, not per IP.
const CHANGE_PASSWORD_RATE_LIMIT = { limit: 5, windowSeconds: 900 };

/** A stable, non-reversible rate-limit key for an email — the address itself never becomes a Redis key. */
function accountKey(email: string): string {
  return createHash("sha256").update(String(email).trim().toLowerCase()).digest("hex").slice(0, 32);
}
const GENERIC_FORGOT_PASSWORD_MESSAGE = "If an account exists for that email, a reset link has been sent.";

@Controller("api/v1/auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly sessionsService: SessionsService,
    private readonly protection: AdaptiveProtectionService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly jwtService: JwtService,
  ) {}

  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // Audit remediation: two independent budgets. Per client IP (the real
    // client address when main.ts `trust proxy` receives a forwarded one;
    // a loose backstop when the peer is only an internal proxy — see
    // enforcePeerRateLimit), and per target account, so a distributed
    // guess against one account is still slowed down.
    await this.enforcePeerRateLimit("login", req.ip, LOGIN_RATE_LIMIT, LOGIN_INTERNAL_PEER_RATE_LIMIT);
    await this.enforceRateLimit(`login-account:${accountKey(dto.email)}`, LOGIN_ACCOUNT_RATE_LIMIT);

    const result = await this.authService.login(dto.email, dto.password, {
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    this.setRefreshCookie(res, result.refreshTokenPlaintext);
    return { data: { access_token: result.accessToken, user: result.user } };
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    if (!refreshToken) {
      throw new UnauthorizedException({ code: "AUTH_TOKEN_INVALID", message: "No refresh token presented." });
    }

    const result = await this.authService.refresh(refreshToken, {
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    this.setRefreshCookie(res, result.refreshTokenPlaintext);
    return { data: { access_token: result.accessToken } };
  }

  /**
   * Deliberately NOT behind SessionGuard: logging out must work when the
   * short-lived access token has already expired (the common case after
   * 15 idle minutes). The caller is identified by whichever credential it
   * still holds — a signature-valid (possibly expired) access token, or
   * the httpOnly refresh cookie. With neither, this is a harmless no-op.
   */
  @Post("logout")
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    let sessionPublicId: string | undefined;
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      try {
        sessionPublicId = this.jwtService.verify<AuthenticatedRequest["user"]>(header.slice("Bearer ".length), { ignoreExpiration: true }).sessionId;
      } catch {
        sessionPublicId = undefined;
      }
    }
    const refreshToken = typeof req.cookies?.[REFRESH_COOKIE_NAME] === "string" ? (req.cookies[REFRESH_COOKIE_NAME] as string) : undefined;
    await this.authService.logout({ sessionPublicId, refreshToken });
    // Audit remediation (re-audit): a browser only drops a cookie when the
    // clearing Set-Cookie names the same path it was set with. Clearing
    // without `path` targeted "/" and left the real cookie in place.
    res.clearCookie(REFRESH_COOKIE_NAME, this.refreshCookieOptions());
    return { data: { success: true } };
  }

  @Post("forgot-password")
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    await this.enforcePeerRateLimit("forgot-password", req.ip, FORGOT_PASSWORD_RATE_LIMIT, FORGOT_PASSWORD_INTERNAL_PEER_RATE_LIMIT);
    await this.enforceRateLimit(`forgot-password-account:${accountKey(dto.email)}`, FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT);
    await this.authService.forgotPassword(dto.email, { ipAddress: req.ip, userAgent: req.headers["user-agent"] });
    // Enumeration-safe: identical response whether or not the account exists.
    return { data: { message: GENERIC_FORGOT_PASSWORD_MESSAGE } };
  }

  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() dto: ResetPasswordDto) {
    await this.authService.resetPassword(dto.token, dto.newPassword);
    return { data: { success: true } };
  }

  @Post("change-password")
  @UseGuards(SessionGuard)
  @HttpCode(HttpStatus.OK)
  async changePassword(@CurrentUser() user: AuthenticatedRequest["user"], @Body() dto: ChangePasswordDto) {
    await this.enforceRateLimit(`change-password:${user.sub}`, CHANGE_PASSWORD_RATE_LIMIT);
    const session = await this.sessionsService.findByPublicId(user.sessionId);
    await this.authService.changePassword(session!.userId, session!.id, dto.currentPassword, dto.newPassword);
    return { data: { success: true } };
  }

  @Get("me")
  @UseGuards(SessionGuard)
  async me(@CurrentUser() user: AuthenticatedRequest["user"]) {
    return { data: { userPublicId: user.sub, sessionId: user.sessionId } };
  }

  private async enforceRateLimit(key: string, options: { limit: number; windowSeconds: number }): Promise<void> {
    const result = await this.protection.checkRateLimit(key, options.limit, options.windowSeconds);
    if (!result.allowed) {
      throw new HttpException(
        { code: "RATE_LIMITED", message: "Too many requests. Please try again later.", retryAfterSeconds: result.retryAfterSeconds },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * The per-IP budget, applied only when `ip` is a real client address. An
   * internal peer address is shared by every user behind that proxy, so it
   * gets the loose backstop instead (its own key prefix, so the two budgets
   * never mix).
   */
  private async enforcePeerRateLimit(
    scope: string,
    ip: string | undefined,
    perClient: { limit: number; windowSeconds: number },
    internalPeer: { limit: number; windowSeconds: number },
  ): Promise<void> {
    if (isInternalPeerAddress(ip)) {
      await this.enforceRateLimit(`${scope}-internal-peer:${ip ?? "unknown"}`, internalPeer);
      return;
    }
    await this.enforceRateLimit(`${scope}:${ip}`, perClient);
  }

  /** One definition for set AND clear — they must agree on path/secure/sameSite for the browser to drop the cookie. (No maxAge here: it belongs to set only.) */
  private refreshCookieOptions(): CookieOptions {
    const isProduction = this.config.get("env", { infer: true }) === "production";
    return { httpOnly: true, secure: isProduction, sameSite: "strict", path: "/api/v1/auth" };
  }

  private setRefreshCookie(res: Response, refreshTokenPlaintext: string): void {
    const auth = this.config.get("auth", { infer: true });
    res.cookie(REFRESH_COOKIE_NAME, refreshTokenPlaintext, { ...this.refreshCookieOptions(), maxAge: auth.refreshTokenTtlSeconds * 1000 });
  }
}
