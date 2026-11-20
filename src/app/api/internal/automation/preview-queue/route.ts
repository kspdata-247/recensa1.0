import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const maxDuration = 30;

export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const header = request.headers.get("authorization");
  if (!secret || !header?.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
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
  const { data, error } = await admin.rpc("refresh_collection_automation_queue");
  if (error) {
    console.error("Automation queue refresh failed:", error.code);
    return NextResponse.json({ error: "Queue refresh failed" }, { status: 503 });
  }
  const { data: diagnostics, error: diagnosticError } = await admin.rpc("diagnose_collection_automation_queue");
  if (diagnosticError) {
    console.error("Automation diagnostics failed:", diagnosticError.code);
    return NextResponse.json({ error: "Diagnostics failed" }, { status: 503 });
  }
  return NextResponse.json({
    status: "dry_run",
    diagnostics: diagnostics?.[0] ?? null,
    candidates: data?.[0]?.candidates ?? 0,
    blocked: data?.[0]?.blocked ?? 0,
    sending_enabled: false,
  }, { headers: { "Cache-Control": "no-store" } });
}
