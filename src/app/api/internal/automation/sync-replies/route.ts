import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { runGoogleReplySync } from "@/lib/company-email/run-google-reply-sync";

export const runtime = "nodejs";
export const maxDuration = 60;

function authorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const supplied = request.headers.get("authorization");
  if (!secret || !supplied?.startsWith("Bearer ")) return false;
  const actual = Buffer.from(supplied.slice(7));
  const expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// This worker only synchronizes replies. It never drafts, approves or sends email.
// Process one mailbox per invocation to respect Gmail's 45-second sync budget.
export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return NextResponse.json({ error: "Worker unavailable" }, { status: 503 });
  }
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: connections, error } = await admin
    .from("company_email_connections")
    .select("id,organization_id")
    .eq("provider", "google")
    .eq("status", "connected")
    .eq("gmail_read_enabled", true)
    .order("connected_at", { ascending: true })
    .limit(100);

  if (error) return NextResponse.json({ error: "Mailbox lookup failed" }, { status: 503 });
  const ids = (connections ?? []).map((item) => item.id);
  if (ids.length === 0) return NextResponse.json({ status: "no_mailboxes" });

  const { data: states, error: stateError } = await admin
    .from("gmail_reply_sync_state")
    .select("connection_id,last_success_at")
    .in("connection_id", ids);
  if (stateError) return NextResponse.json({ error: "Sync state unavailable" }, { status: 503 });
  const lastSync = new Map((states ?? []).map((state) => [
    state.connection_id,
    state.last_success_at ? Date.parse(state.last_success_at) : 0,
  ]));
  const oldest = [...ids].sort((a, b) => (lastSync.get(a) ?? 0) - (lastSync.get(b) ?? 0))[0];

  try {
    const result = await runGoogleReplySync(oldest);
    return NextResponse.json({ status: result.status }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ error: "Reply synchronization failed" }, { status: 502 });
  }
}
