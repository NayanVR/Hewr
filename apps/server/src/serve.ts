import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { WebSocketServer } from "ws";
import { router } from "./router.ts";

function sameToken(given: unknown, token: string) {
  if (typeof given !== "string") return false;
  const [a, b] = [Buffer.from(given), Buffer.from(token)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Loopback only, and every connection must present the token: any web page can reach a local port. */
export function serve(token: string, port = 0): Promise<{ port: number; close: () => void }> {
  if (token.length < 32) throw new Error("Refusing to start without a strong token.");
  const wss = new WebSocketServer({ host: "127.0.0.1", port, maxPayload: 1024 * 1024 });
  applyWSSHandler({
    wss,
    router,
    createContext: ({ info }) => ({ authorized: sameToken(info.connectionParams?.token, token) }),
    keepAlive: { enabled: true, pingMs: 30_000, pongWaitMs: 10_000 },
  });
  return new Promise((resolve, reject) => {
    wss.once("error", reject);
    wss.once("listening", () => resolve({ port: (wss.address() as AddressInfo).port, close: () => wss.close() }));
  });
}
