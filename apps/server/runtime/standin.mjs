// What an app gets instead of a key. The Keeper puts the real one in, on the way out and only for the company it belongs to.
/** Which Keeper this is. Goes up with every change to keeper.mjs or this file, so that Hewr replaces an older one. */
export const KEEPER = 2;

const PATTERN = /hewr\.([A-Z][A-Z0-9_]{2,59})\.key/g;
export const standIn = (name) => `hewr.${name}.key`;
/** The keys that a text stands in for. */
export const namesIn = (text) => [...text.matchAll(PATTERN)].map(([, name]) => name);
export const fill = (text, keys) => text.replace(PATTERN, (whole, name) => keys[name] ?? whole);
/** A name and password sent as "Basic" are wrapped once more. Gives back what is inside, or null when it is something else. */
export function unwrap(header) {
  const inside = /^Basic +([\w+/=-]+)$/i.exec(header)?.[1];
  try {
    return inside ? atob(inside) : null;
  } catch {
    return null;
  }
}
/** Whether what is sent is text that may hold a key, and not a photo. */
export const isText = (headers) => /json|form-urlencoded|text|xml/i.test(headers.get("content-type") ?? "");
