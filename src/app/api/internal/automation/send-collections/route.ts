import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const maxDuration = 30;

export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");

  if (!secret || !authorization?.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);

  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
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

  // Protected, read-only deployment diagnostic.
  if (request.nextUrl.searchParams.get("diagnostic") === "draft_relationship") {
    const { data, error } = await admin
      .from("collection_message_drafts")
      .select("id,collection_message_deliveries(id)")
      .eq("origin", "automatic")
      .eq("status", "draft")
      .limit(10);

    if (error || !data) {
      return NextResponse.json({
        status: "diagnostic_failed",
        check: "draft_relationship",
        error_code: error?.code ?? "query_unavailable",
        sending_enabled: false,
      }, {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      });
    }

    const shapes = data.map((draft) => {
      const relation = draft.collection_message_deliveries;

      if (relation === null) return "null";
      if (Array.isArray(relation)) return "array";
      return typeof relation;
    });

    return NextResponse.json({
      status: "diagnostic_passed",
      check: "draft_relationship",
      drafts_inspected: data.length,
      relationship_shapes: [...new Set(shapes)],
      sending_enabled: false,
    }, {
      headers: { "Cache-Control": "no-store" },
    });
  }

  // Protected, read-only deployment diagnostic.
  if (request.nextUrl.searchParams.get("diagnostic") === "draft_relationship") {
    const { data, error } = await admin
      .from("collection_message_drafts")
      .select("id,collection_message_deliveries(id)")
      .eq("origin", "automatic")
      .eq("status", "draft")
      .limit(10);

    if (error || !data) {
      return NextResponse.json({
        status: "diagnostic_failed",
        check: "draft_relationship",
        error_code: error?.code ?? "query_unavailable",
        sending_enabled: false,
      }, {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      });
    }

    const shapes = data.map((draft) => {
      const relation = draft.collection_message_deliveries;

      if (relation === null) return "null";
      if (Array.isArray(relation)) return "array";
      return typeof relation;
    });

    return NextResponse.json({
      status: "diagnostic_passed",
      check: "draft_relationship",
      drafts_inspected: data.length,
      relationship_shapes: [...new Set(shapes)],
      sending_enabled: false,
    }, {
      headers: { "Cache-Control": "no-store" },
    });
  }

  const { error: refreshError } = await admin.rpc(
    "refresh_collection_automation_queue"
  );

  if (refreshError) {
    return NextResponse.json({ error: "Queue refresh failed" }, { status: 503 });
  }

  const { data: candidate, error: queueError } = await admin
    .from("collection_automation_queue")
    .select("case_id,organization_id")
    .eq("state", "candidate")
    .order("queued_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (queueError) {
    return NextResponse.json({ error: "Queue lookup failed" }, { status: 503 });
  }

  if (!candidate) {
    return NextResponse.json({
      status: "dry_run",
      result: "no_candidates",
      sending_enabled: false,
    });
  }

  const { data: preflight, error: preflightError } = await admin.rpc(
    "preview_automatic_delivery_preflight",
    { target_case_id: candidate.case_id }
  );

  if (preflightError) {
    return NextResponse.json({ error: "Preflight failed" }, { status: 503 });
  }

  const eligibility = preflight?.[0];

  if (!eligibility?.eligible) {
    return NextResponse.json({
      status: "dry_run",
      result: "blocked",
      reasons: eligibility?.reasons ?? ["preflight_unavailable"],
      sending_enabled: false,
    });
  }

  const { data: mailboxes, error: mailboxError } = await admin
    .from("company_email_connections")
    .select("id")
    .eq("organization_id", candidate.organization_id)
    .eq("provider", "google")
    .eq("status", "connected")
    .eq("gmail_read_enabled", true);

  if (mailboxError) {
    return NextResponse.json({ error: "Mailbox lookup failed" }, { status: 503 });
  }

  if (mailboxes?.length !== 1) {
    return NextResponse.json({
      status: "dry_run",
      result: "blocked",
      reasons: ["mailbox_selection_ambiguous"],
      sending_enabled: false,
    });
  }

  return NextResponse.json({
    status: "dry_run",
    result: "eligible",
    sending_enabled: false,
    case_id: candidate.case_id,
    organization_id: candidate.organization_id,
  }, {
    headers: { "Cache-Control": "no-store" },
  });
}
