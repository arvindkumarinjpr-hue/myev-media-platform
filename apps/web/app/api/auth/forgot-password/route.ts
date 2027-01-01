import { NextResponse } from "next/server";
import { BACKEND_AUTH_TIMEOUT_MS, backendFailure, backendFetch } from "../../../../lib/backend-fetch";
import { guardStateChangingRequest, parseJsonObject } from "../../../../lib/request-guard";
import { clientIpHeaders } from "../../../../lib/client-ip";

/**
 * Unauthenticated pass-through — no cookies to read or set. The backend
 * itself is what makes this enumeration-safe (an identical 200 + generic
 * message whether or not the account exists); this route just relays
 * whatever the backend decides, never inspecting or branching on it.
 */
export async function POST(request: Request): Promise<Response> {
  const guarded = await guardStateChangingRequest(request);
  if (!guarded.ok) return guarded.response;
  const body = parseJsonObject(guarded.body);
  if (!body || typeof body.email !== "string") {
    return NextResponse.json({ code: "AUTH_VALIDATION_FAILED", message: "email is required." }, { status: 400 });
  }

  let backendRes: Response;
  try {
    backendRes = await backendFetch(
      "auth/forgot-password",
      { method: "POST", headers: { "Content-Type": "application/json", ...clientIpHeaders(request.headers) }, body: JSON.stringify({ email: body.email }) },
      BACKEND_AUTH_TIMEOUT_MS,
    );
  } catch (error) {
    const failure = backendFailure(error);
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const payload = await backendRes.json().catch(() => ({}));

  return NextResponse.json(payload, { status: backendRes.status });
}
