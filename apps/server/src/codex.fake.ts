import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A pretend OpenAI, so the real Codex can be tried without an account and for free. It answers each request with the next of `answers`. */
type Said = { text: string } | { cmd: string; escalate?: boolean } | { patch: string };
type Answer = Said[] | { status: number; error: object };

export async function fakeOpenAI(answers: Answer[]) {
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!request.url?.endsWith("/responses")) return void response.writeHead(404).end("{}");
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const n = requests.length;
    const answer = answers[n - 1] ?? [{ text: "Done." }];
    if (!Array.isArray(answer)) return void response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify({ error: answer.error }));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("response.created", { response: { id: `r${n}` } });
    const output = answer.map((said, index) => {
      const id = `i${n}_${index}`;
      const item =
        "text" in said
          ? { type: "message", role: "assistant", id, content: [{ type: "output_text", text: said.text }] }
          : "patch" in said
            ? { type: "custom_tool_call", name: "apply_patch", id, call_id: id, input: said.patch }
            : { type: "function_call", name: "exec_command", id, call_id: id, arguments: JSON.stringify({ cmd: said.cmd, ...(said.escalate ? { sandbox_permissions: "require_escalated", justification: "needed" } : {}) }) };
      send("response.output_item.added", { output_index: index, item: "text" in said ? { ...item, content: [] } : item });
      if ("text" in said) send("response.output_text.delta", { item_id: id, output_index: index, content_index: 0, delta: said.text });
      send("response.output_item.done", { output_index: index, item });
      return item;
    });
    send("response.completed", { response: { id: `r${n}`, output, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
