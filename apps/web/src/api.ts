import type { AppRouter } from "@hewr/server";
import { createTRPCClient, createWSClient, TRPCClientError, wsLink } from "@trpc/client";
import { useApp } from "./store.ts";

type Connection = { url: string; token: string };
declare global {
  interface Window {
    /** Present in the desktop app only. The UI must work without it. */
    hewr?: { platform: string; connect: () => Promise<Connection> };
  }
}

// In a browser the address comes in the URL fragment, which is never sent anywhere.
const params = new URLSearchParams(location.hash.slice(1));
const fromUrl = { url: params.get("server") ?? "", token: params.get("token") ?? "" };
const connect = () => window.hewr?.connect() ?? Promise.resolve(fromUrl);

const client = createWSClient({
  // Asked again on every reconnect: a restarted server has a new port and token.
  url: async () => (await connect()).url,
  connectionParams: async () => ({ token: (await connect()).token }),
  retryDelayMs: (attempt) => Math.min(250 * 2 ** attempt, 4_000),
  keepAlive: { enabled: true, intervalMs: 20_000, pongTimeoutMs: 5_000 },
  onOpen: () => useApp.setState({ online: true }),
  onClose: () => useApp.setState({ online: false }),
});

export const api = createTRPCClient<AppRouter>({ links: [wsLink({ client })] });

/** Run something the user asked for; if it fails, say so where they can see it. */
export async function attempt<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    const known = error instanceof TRPCClientError && error.message.length < 200;
    useApp.setState({ notice: known ? error.message : "That didn’t work. Please try again." });
    return undefined;
  }
}
