import { Form, redirect, useLoaderData } from "react-router";
import { destroyCustomerSession, noStoreHeaders, requireCustomerSession, sessionTokenFromRequest } from "../services/customer-session.server";
import { getIdentityService } from "../services/identity-runtime.server";
import { safeStorefrontReturnPath } from "../services/login-handoff.server";

export async function loader({ request }: { request: Request }) {
  const { identity } = await requireCustomerSession(request, getIdentityService());
  const url = new URL(request.url);
  const storefrontOrigin = process.env.STOREFRONT_ORIGIN;
  const backUrl = storefrontOrigin
    ? new URL(safeStorefrontReturnPath(url.searchParams.get("return_to")), storefrontOrigin).toString()
    : null;
  const headers = noStoreHeaders();
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify({ phone: identity.phone, backUrl }), { headers });
}

export async function action({ request }: { request: Request }) {
  const service = getIdentityService();
  await requireCustomerSession(request, service);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "logout") {
    await service.destroySession(sessionTokenFromRequest(request));
    const headers = noStoreHeaders();
    headers.append("Set-Cookie", destroyCustomerSession());
    return redirect("/account/login", { headers });
  }
  throw new Response("Not found", { status: 404, headers: noStoreHeaders() });
}

export default function Profile() {
  const { phone, backUrl } = useLoaderData() as { phone: string; backUrl: string | null };
  return (
    <main className="identity-shell">
      <section className="identity-card identity-profile" aria-labelledby="profile-title">
        <p className="identity-kicker">FASHIONPUR ACCOUNT</p>
        <h1 id="profile-title">Your profile</h1>
        <p className="identity-verified">Verified mobile: {phone}</p>
        <div className="identity-form">
          {backUrl ? <a className="identity-secondary" style={{ textAlign: "center", textDecoration: "none", display: "block" }} href={backUrl}>Continue shopping</a> : null}
          <Form method="post"><input type="hidden" name="intent" value="logout" /><button style={{ width: "100%" }} type="submit">Log out</button></Form>
        </div>
      </section>
    </main>
  );
}
