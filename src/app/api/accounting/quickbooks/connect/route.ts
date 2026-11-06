import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { randomBytes } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import {
  quickbooksConfig,
  QUICKBOOKS_STATE_COOKIE,
  QUICKBOOKS_CONTEXT_COOKIE,
  quickbooksAuthorizationUrl,
} from "@/lib/accounting/quickbooks";

export async function GET(request: Request) {
  const origin = new URL(process.env.QUICKBOOKS_REDIRECT_URI || "https://recensa.io/api/accounting/quickbooks/callback").origin;
  const settingsUrl = new URL("/dashboard/settings/accounting", origin);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.redirect(new URL("/login", origin));
  }

  const { data: memberships, error } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);

  if (error || !memberships || memberships.length !== 1) {
    settingsUrl.searchParams.set("error", "organization");
    return NextResponse.redirect(settingsUrl);
  }

  const membership = memberships[0];

  if (!["owner", "admin"].includes(membership.role)) {
    settingsUrl.searchParams.set("error", "permission");
    return NextResponse.redirect(settingsUrl);
  }

  const state = randomBytes(32).toString("base64url");

  let authorizationUrl: URL;

  try {
    authorizationUrl = quickbooksAuthorizationUrl(state);
  } catch {
    settingsUrl.searchParams.set("error", "configuration");
    return NextResponse.redirect(settingsUrl);
  }

  const jar = await cookies();
  const cookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    path: "/api/accounting/quickbooks",
    maxAge: 600,
  };

  jar.set(QUICKBOOKS_STATE_COOKIE, state, cookieOptions);
  jar.set(
    QUICKBOOKS_CONTEXT_COOKIE,
    JSON.stringify({
      userId: user.id,
      organizationId: membership.organization_id,
    }),
    cookieOptions
  );

  return NextResponse.redirect(authorizationUrl);
}
