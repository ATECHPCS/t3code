// Local maintenance: dispatch thread.delete for each thread id in a file.
// Usage: T3_TOKEN=... node scripts/local-delete-threads.ts <ids-file> [origin]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Socket } from "effect/socket";
import { RpcClient, RpcSerialization } from "effect/rpc";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_HEADER,
  CommandId,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";

const [idsFile, origin = "http://127.0.0.1:3773"] = process.argv.slice(2);
const token = process.env.T3_TOKEN;
if (!idsFile || !token)
  throw new Error("usage: T3_TOKEN=... node local-delete-threads.ts <ids-file>");
const ids = NodeFS.readFileSync(idsFile, "utf8")
  .split("\n")
  .map((s) => s.trim())
  .filter(Boolean);

const ticketResponse = await fetch(`${origin}/api/auth/websocket-ticket`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  },
});
if (!ticketResponse.ok)
  throw new Error(`ticket ${ticketResponse.status} ${await ticketResponse.text()}`);
const { ticket } = (await ticketResponse.json()) as { ticket: string };

const layer = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(
    Socket.layerWebSocket(
      `${origin.replace("http:", "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
  ),
  Layer.provide(RpcSerialization.layerJson),
);

const program = Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup);
  let ok = 0;
  let failed = 0;
  for (const [index, id] of ids.entries()) {
    const result = yield* client["orchestration.dispatchCommand"]({
      type: "thread.delete",
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      threadId: ThreadId.make(id),
    } as never).pipe(Effect.result);
    if (result._tag === "Success") ok++;
    else {
      failed++;
      console.error(`FAIL ${id}: ${JSON.stringify(result.failure).slice(0, 300)}`);
    }
    if ((index + 1) % 50 === 0) console.log(`${index + 1}/${ids.length} ok=${ok} failed=${failed}`);
  }
  console.log(`done ok=${ok} failed=${failed}`);
}).pipe(Effect.scoped, Effect.provide(layer));

await Effect.runPromise(program);
process.exit(0);
