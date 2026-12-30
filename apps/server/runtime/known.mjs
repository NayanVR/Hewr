// The services Hewr knows: where their keys may go, and what the preview answers in their place. How to connect one, and what it
// costs, is in services.ts.

/** `open`: not secret, and the app has a use for it as it is. `perDay`: what an app may send until the person allows more. */
export const KNOWN = {
  whatsapp: { host: "graph.facebook.com", keys: ["WHATSAPP_PHONE_ID", "WHATSAPP_TOKEN"], open: ["WHATSAPP_PHONE_ID"], perDay: 100, sample: { WHATSAPP_PHONE_ID: "100000000000000" } },
  razorpay: { host: "api.razorpay.com", keys: ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"], open: ["RAZORPAY_KEY_ID"], perDay: 200, sample: { RAZORPAY_KEY_ID: "rzp_test_preview" } },
};
export const PER_DAY = 100;

/** What the Keeper has to know about each service in `hewr.json`. */
export function servicesOf({ services = {} }) {
  return Object.entries(services).map(([service, { site, keys = {} }]) => {
    if (Object.hasOwn(KNOWN, service)) return { service, ...KNOWN[service], secret: KNOWN[service].keys.filter((name) => !KNOWN[service].open.includes(name)) };
    const open = Object.keys(keys).filter((name) => keys[name].open);
    return { service, host: site ?? null, keys: Object.keys(keys), open, secret: Object.keys(keys).filter((name) => !open.includes(name)), perDay: PER_DAY, sample: Object.fromEntries(open.map((name) => [name, "preview"])) };
  });
}
