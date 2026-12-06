import { NextRequest, NextResponse } from "next/server";

function combineSharedText(parts: Array<string | null | undefined>): string {
  return parts
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .join(" — ")
    .slice(0, 2000);
}

/**
 * Cold fallback for OS Share Sheet links if the Service Worker has not yet taken control.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const combined = combineSharedText([
    searchParams.get("url"),
    searchParams.get("text"),
    searchParams.get("title"),
  ]);

  const target = new URL("/bridge", request.url);
  if (combined) {
    target.searchParams.set("shared", combined);
  }
  return NextResponse.redirect(target, 303);
}

export async function POST(request: NextRequest) {
  let combined = "";
  try {
    const form = await request.formData();
    combined = combineSharedText([
      typeof form.get("url") === "string" ? (form.get("url") as string) : "",
      typeof form.get("text") === "string" ? (form.get("text") as string) : "",
      typeof form.get("title") === "string" ? (form.get("title") as string) : "",
    ]);
  } catch {
    // ignore malformed multipart payload
  }

  const target = new URL("/bridge", request.url);
  if (combined) {
    target.searchParams.set("shared", combined);
  }
  return NextResponse.redirect(target, 303);
}
