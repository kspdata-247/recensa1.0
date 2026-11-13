import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import { encryptToken, GOOGLE_STATE_COOKIE, GOOGLE_VERIFIER_COOKIE, GOOGLE_CONTEXT_COOKIE, googleConfig, googleGrantedPermissions } from "@/lib/company-email/google";

function equal(a: string, b: string) {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export async function GET(request: Request) {
  const url = new URL(request.url);
  const finish = (status: string) => NextResponse.redirect(new URL(`/dashboard/settings/email?${status}`, url.origin));
  const jar = await cookies();
  const expectedState = jar.get(GOOGLE_STATE_COOKIE)?.value;
  const verifier = jar.get(GOOGLE_VERIFIER_COOKIE)?.value;
  const contextValue = jar.get(GOOGLE_CONTEXT_COOKIE)?.value;
  jar.delete(GOOGLE_STATE_COOKIE);
  jar.delete(GOOGLE_VERIFIER_COOKIE);
  jar.delete(GOOGLE_CONTEXT_COOKIE);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !expectedState || !equal(state, expectedState) || !verifier || !code || !contextValue) {
    console.error("GOOGLE_OAUTH_DIAG", {
      stage: "cookie_validation",
      hasState: !!state,
      hasExpectedState: !!expectedState,
      stateMatches: !!state && !!expectedState && equal(state, expectedState),
      hasVerifier: !!verifier,
      hasCode: !!code,
      hasContext: !!contextValue,
    });
    return finish("error=authorization");
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return finish("error=session");
  let context: { userId: string; organizationId: string; expectedEmail?: string | null };
  try { context = JSON.parse(contextValue); } catch {
    console.error("GOOGLE_OAUTH_DIAG", { stage: "context_parse" });
    return finish("error=authorization");
  }
  if (context.userId !== user.id || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(context.organizationId)) {
    console.error("GOOGLE_OAUTH_DIAG", { stage: "context_validation" });
    return finish("error=authorization");
  }
  const { data: membership, error: membershipError } = await supabase.from("organization_members")
    .select("role").eq("user_id", user.id).eq("organization_id", context.organizationId).single();
  if (membershipError || !membership || !["owner", "admin"].includes(membership.role)) return finish("error=permission");
  try {
    const config = googleConfig();
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: config.clientId, client_secret: config.clientSecret,
        redirect_uri: config.redirectUri, grant_type: "authorization_code", code_verifier: verifier }),
      cache: "no-store",
    });
    if (!tokenResponse.ok) {
      const errorBody = await tokenResponse.json().catch(() => ({})) as { error?: string };
      console.error("GOOGLE_OAUTH_DIAG", {
        stage: "token_exchange",
        status: tokenResponse.status,
        googleError: errorBody.error ?? "unknown",
      });
      return finish("error=authorization");
    }
    const tokens = await tokenResponse.json() as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string };
    if (!tokens.access_token || !tokens.refresh_token || !tokens.id_token) return finish("error=refresh_token");
    const permissions = googleGrantedPermissions(tokens.scope);
    if (!permissions.canSend) return finish("error=permissions");
    const profileResponse = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(tokens.id_token), { cache: "no-store" });
    if (!profileResponse.ok) return finish("error=identity");
    const profile = await profileResponse.json() as { aud?: string; iss?: string; email?: string; email_verified?: string | boolean; name?: string };
    if (profile.aud !== config.clientId || !["accounts.google.com", "https://accounts.google.com"].includes(profile.iss ?? "") ||
        !profile.email || ![true, "true"].includes(profile.email_verified ?? false)) return finish("error=identity");
    if (context.expectedEmail &&
        profile.email.toLowerCase() !== context.expectedEmail.toLowerCase()) {
      return finish("error=mailbox_mismatch");
    }
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!serviceKey) return finish("error=configuration");
    const admin = createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await admin.rpc("complete_google_mailbox_connection", {
      target_user_id: user.id,
      target_organization_id: context.organizationId,
      target_email: profile.email,
      target_display_name: profile.name ?? null,
      encrypted_access_token: encryptToken(tokens.access_token, config.key),
      encrypted_refresh_token: encryptToken(tokens.refresh_token, config.key),
      target_gmail_read_enabled: permissions.canRead,
      token_expires_at: new Date(Date.now() + Math.max(60, tokens.expires_in ?? 3600) * 1000).toISOString(),
    });
    if (error) { console.error("Mailbox save failed", error.code); return finish("error=save"); }
    return finish("connected=google");
  } catch (error) {
    console.error("Google mailbox connection failed", error instanceof Error ? error.name : "unknown");
    return finish("error=connection");
  }
}
