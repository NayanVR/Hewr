// In the preview nothing is really sent. This answers in place of the other company, closely enough that the app carries on as
// it would online. What would have been sent is shown to the person instead.
import { randomBytes } from "node:crypto";

const LINKS = "/@hewr/pay/";
const id = (start) => start + randomBytes(7).toString("hex");
const page = (title, text, button = "") => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:24rem;margin:20vh auto;padding:0 1.5rem}h1{font-size:1.4rem;margin:0 0 .5rem}button{font:inherit;padding:.6rem 1.1rem;border-radius:.6rem;border:0;background:CanvasText;color:Canvas;cursor:pointer}</style>
<h1>${title}</h1><p>${text}</p>${button}`;

/** `origin`: where the preview is. */
export function pretender(origin) {
  const links = new Map();
  /** Payment links, as far as an app needs them. */
  const razorpay = (method, path, query, body) => {
    if (path.at(-1) === "payment_links" && method === "POST") {
      const link = { id: id("plink_"), amount: body.amount, amount_paid: 0, currency: body.currency ?? "INR", description: body.description ?? "", reference_id: body.reference_id ?? "", status: "created", payments: [], created_at: Math.floor(Date.now() / 1000) };
      link.short_url = `${origin}${LINKS}${link.id}`;
      links.set(link.id, link);
      return link;
    }
    if (path.at(-1) === "payment_links") return { payment_links: [...links.values()].filter((link) => !query.has("reference_id") || link.reference_id === query.get("reference_id")) };
    if (path.at(-1) === "cancel" && links.get(path.at(-2))?.status === "created") return Object.assign(links.get(path.at(-2)), { status: "cancelled" });
    return links.get(path.at(-1)) ?? { id: id("pretend_"), status: "created" };
  };
  const whatsapp = (method, _path, _query, body) => {
    if (method !== "POST") return { id: "100000000000000", display_phone_number: "+91 00000 00000", verified_name: "Preview", data: [] };
    return { messaging_product: "whatsapp", contacts: [{ input: String(body.to ?? ""), wa_id: String(body.to ?? "").replace(/\D/g, "") }], messages: [{ id: id("wamid."), message_status: "accepted" }] };
  };

  return {
    answer(service, method, address, text) {
      const { pathname, searchParams } = new URL(address);
      let body = {};
      try {
        body = JSON.parse(text);
      } catch {
        // Not every company takes JSON.
      }
      const path = pathname.split("/").filter(Boolean);
      if (service === "razorpay") return razorpay(method, path, searchParams, body);
      if (service === "whatsapp") return whatsapp(method, path, searchParams, body);
      return { id: id("preview_"), ok: true, success: true, status: "ok" };
    },
    /** The page a customer would pay on. Pressing the button counts as paid, so that what follows can be tried too. */
    page(url, method) {
      if (!url.startsWith(LINKS)) return null;
      const link = links.get(url.slice(LINKS.length).split("?")[0]);
      if (!link) return page("This link is gone", "The preview was started again since. Ask for a new one in your app.");
      if (method === "POST") Object.assign(link, { status: "paid", amount_paid: link.amount, payments: [{ payment_id: id("pay_"), amount: link.amount, status: "captured" }] });
      if (link.status === "paid") return page("Paid, in the preview", "No money moved. Close this and look at your app again.");
      const price = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(link.amount / 100);
      return page(`Your customer pays ${price} here`, "This is what Razorpay’s page stands for in the preview. No money moves.", `<form method="post"><button>Pretend it’s paid</button></form>`);
    },
  };
}
