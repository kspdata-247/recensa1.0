import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import {
  QUICKBOOKS_STATE_COOKIE,
  QUICKBOOKS_CONTEXT_COOKIE,
  quickbooksConfig,
  exchangeQuickbooksCode,
  encryptToken,
} from "@/lib/accounting/quickbooks";


function secureEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = new URL(process.env.QUICKBOOKS_REDIRECT_URI || "https://recensa.io/api/accounting/quickbooks/callback").origin;
  const finish = (status: string) =>
    NextResponse.redirect(
      new URL(`/dashboard/settings/accounting?${status}`, origin)
    );

  const jar = await cookies();
  const expectedState = jar.get(QUICKBOOKS_STATE_COOKIE)?.value;
  const contextValue = jar.get(QUICKBOOKS_CONTEXT_COOKIE)?.value;

  jar.delete(QUICKBOOKS_STATE_COOKIE);
  jar.delete(QUICKBOOKS_CONTEXT_COOKIE);

  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const realmId = url.searchParams.get("realmId");

  if (
    !state ||
    !expectedState ||
    !secureEqual(state, expectedState) ||
    !code ||
    !realmId ||
    !/^[0-9]{1,200}$/.test(realmId) ||
    !contextValue
  ) {
    return finish("error=authorization");
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return finish("error=session");

  let context: { userId: string; organizationId: string };

  try {
    context = JSON.parse(contextValue);
  } catch {
    return finish("error=authorization");
  }

  if (
    context.userId !== user.id ||
    !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(context.organizationId)
  ) {
    return finish("error=authorization");
  }

  const { data: membership, error: membershipError } = await supabase
    .from("organization_members")
    .select("role")
    .eq("user_id", user.id)
    .eq("organization_id", context.organizationId)
    .single();

  if (
    membershipError ||
    !membership ||
    !["owner", "admin"].includes(membership.role)
  ) {
    return finish("error=permission");
  }

  try {
    const config = quickbooksConfig();
    const tokens = await exchangeQuickbooksCode(code);

    const apiBase =
      config.environment === "production"
        ? "https://quickbooks.api.intuit.com"
        : "https://sandbox-quickbooks.api.intuit.com";

    const companyResponse = await fetch(
      `${apiBase}/v3/company/${realmId}/companyinfo/${realmId}?minorversion=75`,
      {
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          Accept: "application/json",
        },
        cache: "no-store",
      }
    );

    if (!companyResponse.ok) {
      console.error("QuickBooks company verification failed", companyResponse.status);
      return finish("error=company");
    }

    const companyData = (await companyResponse.json()) as {
      CompanyInfo?: { CompanyName?: string };
    };

    const companyName = companyData.CompanyInfo?.CompanyName;

    if (!companyName || typeof companyName !== "string") {
      return finish("error=company");
    }

    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

    if (!serviceKey || !supabaseUrl) {
      return finish("error=configuration");
    }

    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { error } = await admin.rpc("complete_quickbooks_connection", {
      target_user_id: user.id,
      target_organization_id: context.organizationId,
      target_company_id: realmId,
      target_company_name: companyName,
      encrypted_access_token: encryptToken(tokens.accessToken, config.key),
      encrypted_refresh_token: encryptToken(tokens.refreshToken, config.key),
      access_expires_at: tokens.accessExpiresAt,
      refresh_expires_at: tokens.refreshExpiresAt,
    });

    if (error) {
      console.error("QuickBooks connection save failed", error.code);
      return finish("error=save");
    }

    return finish("connected=quickbooks");
  } catch (error) {
    console.error(
      "QuickBooks OAuth failed",
      error instanceof Error ? error.message : "unknown"
    );
    return finish("error=connection");
  }
}
