import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createHash, randomBytes } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import { GOOGLE_SCOPE, GOOGLE_STATE_COOKIE, GOOGLE_VERIFIER_COOKIE, GOOGLE_CONTEXT_COOKIE, googleConfig } from "@/lib/company-email/google";

export async function GET(request: Request) {
  const origin = new URL(request.url).origin;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL("/login", origin));
  const { data: memberships, error: membershipError } = await supabase.from("organization_members")
    .select("organization_id,role").eq("user_id", user.id).limit(2);
  if (membershipError || !memberships || memberships.length !== 1)
    return NextResponse.redirect(new URL("/dashboard/settings/email?error=organization", origin));
  const membership = memberships[0];
  if (!["owner", "admin"].includes(membership.role))
    return NextResponse.redirect(new URL("/dashboard/settings/email?error=permission", origin));
  let config: ReturnType<typeof googleConfig>;
  try { config = googleConfig(); }
  catch { return NextResponse.redirect(new URL("/dashboard/settings/email?error=configuration", origin)); }
  const requestedConnectionId = new URL(request.url).searchParams.get("connection_id");
  let expectedEmail: string | null = null;

  if (requestedConnectionId) {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(requestedConnectionId))
      return NextResponse.redirect(new URL("/dashboard/settings/email?error=connection", origin));

    const { data: mailbox, error: mailboxError } = await supabase
      .from("company_email_connections")
      .select("email_address,provider,status")
      .eq("id", requestedConnectionId)
      .eq("organization_id", membership.organization_id)
      .single();

    if (mailboxError || !mailbox || mailbox.provider !== "google" || mailbox.status !== "connected")
      return NextResponse.redirect(new URL("/dashboard/settings/email?error=connection", origin));

    expectedEmail = mailbox.email_address.toLowerCase();
  }

  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const jar = await cookies();
  const options = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/api/company-email/google", maxAge: 600 };
  jar.set(GOOGLE_STATE_COOKIE, state, options);
  jar.set(GOOGLE_VERIFIER_COOKIE, verifier, options);
  jar.set(GOOGLE_CONTEXT_COOKIE, JSON.stringify({ userId: user.id, organizationId: membership.organization_id, expectedEmail }), options);
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return NextResponse.redirect(url);
}
