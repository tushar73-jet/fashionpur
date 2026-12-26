import crypto from "node:crypto";
import { noStoreHeaders } from "../services/customer-session.server";
import { runCartRecoveryBatch } from "../services/cart-recovery.server";

function isAuthorized(request: Request): boolean | "unconfigured" {
  const expected = process.env.CRON_SECRET?.trim() || "";
  if (!expected) return "unconfigured";
  const auth = request.headers.get("authorization") ?? "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!supplied) return false;
  const expectedBuf = Buffer.from(expected);
  const suppliedBuf = Buffer.from(supplied);
  if (expectedBuf.length !== suppliedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

async function handle(request: Request) {
  const headers = noStoreHeaders();
  headers.set("content-type", "application/json");
  const authorized = isAuthorized(request);
  if (authorized === "unconfigured") {
    return new Response(JSON.stringify({ error: "CRON_SECRET is not configured." }), { status: 503, headers });
  }
  if (!authorized) {
    return new Response(JSON.stringify({ error: "Unauthorized." }), { status: 401, headers });
  }
  try {
    const summary = await runCartRecoveryBatch();
    return new Response(JSON.stringify({ ok: true, ...summary }), { status: 200, headers });
  } catch {
    return new Response(JSON.stringify({ error: "Recovery batch failed." }), { status: 500, headers });
  }
}

export async function loader({ request }: { request: Request }) {
  return handle(request);
}

export async function action({ request }: { request: Request }) {
  return handle(request);
}
