import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { runGoogleReplySync } from "@/lib/company-email/run-google-reply-sync";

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
async function handleSync(request: NextRequest) {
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
  const { data: connectionId, error: claimError } = await admin.rpc("claim_background_sync", {
    target_kind: "replies",
  });
  if (claimError) return NextResponse.json({ error: "Mailbox claim failed" }, { status: 503 });
  if (!connectionId) return NextResponse.json({ status: "no_mailboxes_due" });

  try {
    const result = await runGoogleReplySync(connectionId);
    return NextResponse.json({ status: result.status }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ error: "Reply synchronization failed" }, { status: 502 });
  }
}

// Vercel Cron invokes GET with Authorization: Bearer CRON_SECRET.
// POST remains available for explicitly authorized operational testing.
export async function GET(request: NextRequest) {
  return handleSync(request);
}

export async function POST(request: NextRequest) {
  return handleSync(request);
}
