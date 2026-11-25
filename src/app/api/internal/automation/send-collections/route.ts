import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { runAutomaticCollectionDelivery } from "@/lib/company-email/automatic-delivery-worker";

export const maxDuration = 60;

const SCAN_BUDGET_MS = 10_000;

export async function POST(request: NextRequest) {
  const scanDeadline = Date.now() + SCAN_BUDGET_MS;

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

  const { error: refreshError } = await admin.rpc(
    "refresh_collection_automation_queue"
  );

  if (refreshError) {
    return NextResponse.json({ error: "Queue refresh failed" }, { status: 503 });
  }

  const { data: candidates, error: queueError } = await admin
    .from("collection_automation_queue")
    .select("case_id,organization_id")
    .eq("state", "candidate")
    .order("last_inspected_at", {
      ascending: true,
      nullsFirst: true,
    })
    .order("queued_at", { ascending: true })
    .order("case_id", { ascending: true })
    .limit(20);

  if (queueError || !candidates) {
    return NextResponse.json({ error: "Queue lookup failed" }, { status: 503 });
  }

  if (candidates.length === 0) {
    return NextResponse.json({
      status: "dry_run",
      result: "no_candidates",
      sending_enabled: false,
    });
  }

  const blockedReasons = new Set<string>();

  for (const candidate of candidates) {
    if (Date.now() >= scanDeadline) {
      return NextResponse.json({
        status: "deferred",
        result: "scan_budget_exhausted",
        sending_enabled: false,
      }, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    const { error: inspectionError } = await admin
      .from("collection_automation_queue")
      .update({ last_inspected_at: new Date().toISOString() })
      .eq("case_id", candidate.case_id)
      .eq("organization_id", candidate.organization_id)
      .eq("state", "candidate");

    if (inspectionError) {
      return NextResponse.json({
        error: "Queue inspection tracking failed",
      }, { status: 503 });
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
      for (const reason of eligibility?.reasons ?? ["preflight_unavailable"]) {
        blockedReasons.add(reason);
      }
      continue;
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
      blockedReasons.add("mailbox_selection_ambiguous");
      continue;
    }

    // Require explicit deployment-level activation.
    // Preview deployments must never submit real customer emails.
    const sendingEnabled =
      process.env.VERCEL_ENV === "production" &&
      process.env.AUTOMATIC_COLLECTION_SENDING_ENABLED === "true";

    if (Date.now() >= scanDeadline) {
      return NextResponse.json({
        status: "deferred",
        result: "scan_budget_exhausted",
        sending_enabled: false,
      }, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (sendingEnabled) {
      try {
        const result = await runAutomaticCollectionDelivery(
          candidate.case_id,
          mailboxes[0].id,
        );

        return NextResponse.json({
          status: "execution",
          result: result.status,
          sending_enabled: true,
        }, {
          headers: { "Cache-Control": "no-store" },
        });
      } catch {
        return NextResponse.json({
          status: "execution_error",
          sending_enabled: true,
        }, {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        });
      }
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

  return NextResponse.json({
    status: "dry_run",
    result: "blocked",
    reasons: [...blockedReasons],
    candidates_inspected: candidates.length,
    sending_enabled: false,
  }, {
    headers: { "Cache-Control": "no-store" },
  });
}
