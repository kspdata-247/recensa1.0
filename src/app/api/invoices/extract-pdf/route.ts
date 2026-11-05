import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";


const MAX_PDF_BYTES = 5 * 1024 * 1024;

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } =
      await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: "Please sign in." },
        { status: 401 }
      );
    }

    const { data: memberships, error: membershipError } =
      await supabase
        .from("organization_members")
        .select("organization_id,role")
        .eq("user_id", user.id)
        .limit(2);

    if (membershipError || memberships?.length !== 1 ||
        !["owner", "admin"].includes(memberships[0].role)) {
      return NextResponse.json(
        { error: "Invoice import requires company owner or admin access." },
        { status: 403 }
      );
    }

    const length = Number(request.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_PDF_BYTES + 65536) {
      return NextResponse.json(
        { error: "PDF exceeds the 5 MB limit." },
        { status: 413 }
      );
    }

    const form = await request.formData();
    const file = form.get("file");

    if (!(file instanceof File) ||
        file.size === 0 ||
        file.size > MAX_PDF_BYTES) {
      return NextResponse.json(
        { error: "Select a PDF smaller than 5 MB." },
        { status: 400 }
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());

    if (new TextDecoder("ascii").decode(bytes.slice(0, 5)) !== "%PDF-") {
      return NextResponse.json(
        { error: "Invalid PDF file." },
        { status: 400 }
      );
    }

    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

    const { resolve } = await import("node:path");
    const { pathToFileURL } = await import("node:url");

    const workerPath = resolve(
      process.cwd(),
      "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"
    );

    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;

    let document;
    const loadingTask = pdfjs.getDocument({
        data: bytes,
        useSystemFonts: true,
      });
    try {
      document = await loadingTask.promise;
    } catch (error) {
      console.error("PDF document loading failed:", {
        name: error instanceof Error ? error.name : "Unknown",
        message: error instanceof Error ? error.message : String(error),
      });

      await loadingTask.destroy().catch(() => {});

      return NextResponse.json(
        { error: "Unable to read this PDF. It may be damaged or password protected." },
        { status: 422 }
      );
    }

    try {
      if (document.numPages > 20) {
        return NextResponse.json(
          { error: "PDFs are limited to 20 pages." },
          { status: 400 }
        );
      }

      const pages: string[] = [];

      for (let i = 1; i <= document.numPages; i++) {
        const page = await document.getPage(i);
        const content = await page.getTextContent();

        const lines: string[] = [];
        let currentLine = "";
        let previousY: number | null = null;

        for (const item of content.items) {
          if (!("str" in item) || typeof item.str !== "string") continue;

          const y = "transform" in item &&
            Array.isArray(item.transform)
            ? Number(item.transform[5])
            : null;

          if (
            previousY !== null &&
            y !== null &&
            Math.abs(y - previousY) > 3
          ) {
            if (currentLine.trim()) lines.push(currentLine.trim());
            currentLine = "";
          }

          currentLine += (currentLine ? " " : "") + item.str;

          if (y !== null) previousY = y;

          if ("hasEOL" in item && item.hasEOL) {
            if (currentLine.trim()) lines.push(currentLine.trim());
            currentLine = "";
            previousY = null;
          }
        }

        if (currentLine.trim()) lines.push(currentLine.trim());
        const text = lines.join("\n");

        pages.push(text);
        page.cleanup();
      }

      const text = pages.join("\n").trim();

      if (text.length < 30) {
        return NextResponse.json(
          { error: "No readable invoice text found. Scanned PDFs are not supported yet." },
          { status: 422 }
        );
      }

      return NextResponse.json({
        success: true,
        filename: file.name,
        pages: document.numPages,
        text: text.slice(0, 30000),
      });
    } finally {
      await loadingTask.destroy();
    }
  } catch (error) {
    console.error("PDF extraction failed:", error instanceof Error ? error.message : "Unknown error");

    return NextResponse.json(
      { error: "Unable to process the PDF." },
      { status: 500 }
    );
  }
}
