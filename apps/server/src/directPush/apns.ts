// @effect-diagnostics nodeBuiltinImport:off -- APNs needs HTTP/2 and an ES256 signer; Effect has neither.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { DirectPushAlertPhase } from "./directPushAlerts.ts";
import type { DirectPushRequest } from "./directPushRequests.ts";

export type ApsEnvironment = "sandbox" | "production";

const apnsOrigin = (environment: ApsEnvironment) =>
  environment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";

/** ES256 provider token: header `kid`, claims `iss` and `iat`, signature in JOSE (r||s) form. */
export function signApnsProviderToken(input: {
  readonly privateKeyPem: string;
  readonly keyId: string;
  readonly teamId: string;
  readonly issuedAtSeconds: number;
}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "ES256", kid: input.keyId })}.${encode({
    iss: input.teamId,
    iat: input.issuedAtSeconds,
  })}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: NodeCrypto.createPrivateKey(input.privateKeyPem),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

const ALERT_CATEGORY = { approval: "T3_APPROVAL", input: "T3_INPUT", done: "T3_DONE" } as const;

function requestFields(request: DirectPushRequest | null) {
  if (request === null) return {};
  return request.kind === "approval"
    ? {
        threadId: request.threadId,
        approvalRequestId: request.approvalRequestId,
        approvalSummary: request.approvalSummary,
      }
    : {
        threadId: request.threadId,
        requestId: request.requestId,
        question: request.question,
        options: request.options,
      };
}

/**
 * The relay's shape plus an actionable category. `body` is the userInfo the app reads; for a
 * waiting subagent its `threadId` is the subagent's (which owns the request), while `deepLink`
 * and the notification group stay on the top-level thread.
 */
export function apnsAlertPayload(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly body: string;
  readonly phase: DirectPushAlertPhase;
  /** Set only when it matches the phase's kind. */
  readonly request: DirectPushRequest | null;
}) {
  const kind =
    input.phase === "waiting_for_approval"
      ? "approval"
      : input.phase === "waiting_for_input"
        ? "input"
        : "done";
  const request = input.request?.kind === kind ? input.request : null;
  return {
    aps: {
      alert: { title: input.title, body: input.body },
      sound: "default",
      category: ALERT_CATEGORY[kind],
      // Siri announces time-sensitive alerts (e.g. in CarPlay) and they break through Focus.
      "interruption-level": kind === "done" ? "active" : "time-sensitive",
      "thread-id": `${input.environmentId}/${input.threadId}`,
    },
    body: {
      environmentId: input.environmentId,
      threadId: input.threadId,
      deepLink: `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`,
      kind,
      ...requestFields(request),
    },
  };
}

export interface ApnsResponse {
  readonly status: number;
  readonly reason: string | undefined;
}

/** APNs answers that mean the token will never work for this topic again. */
export function isDeadDeviceToken(response: ApnsResponse): boolean {
  return (
    response.status === 410 ||
    (response.status === 400 &&
      (response.reason === "BadDeviceToken" ||
        response.reason === "DeviceTokenNotForTopic" ||
        response.reason === "Unregistered"))
  );
}

function parseReason(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" &&
      parsed !== null &&
      "reason" in parsed &&
      typeof parsed.reason === "string"
      ? parsed.reason
      : undefined;
  } catch {
    return undefined;
  }
}

export const connectApns = (environment: ApsEnvironment) => {
  const session = NodeHttp2.connect(apnsOrigin(environment));
  // Failures reach each request's stream; this only keeps the session error from going unhandled.
  session.on("error", () => {});
  return session;
};

export const postApns = (
  session: NodeHttp2.ClientHttp2Session,
  input: {
    readonly deviceToken: string;
    /** The app's bundle ID; Live Activity pushes add `.push-type.liveactivity`. */
    readonly bundleId: string;
    readonly pushType: "alert" | "liveactivity";
    readonly priority: "5" | "10";
    readonly providerToken: string;
    readonly payload: unknown;
  },
) =>
  new Promise<ApnsResponse>((resolve, reject) => {
    const stream = session.request({
      ":method": "POST",
      ":path": `/3/device/${input.deviceToken}`,
      authorization: `bearer ${input.providerToken}`,
      "apns-topic":
        input.pushType === "liveactivity"
          ? `${input.bundleId}.push-type.liveactivity`
          : input.bundleId,
      "apns-push-type": input.pushType,
      "apns-priority": input.priority,
      "content-type": "application/json",
    });
    let status = 0;
    let body = "";
    stream.setEncoding("utf8");
    stream.on("response", (headers) => {
      status = Number(headers[":status"]);
    });
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => resolve({ status, reason: parseReason(body) }));
    stream.on("error", reject);
    stream.end(JSON.stringify(input.payload));
  });
