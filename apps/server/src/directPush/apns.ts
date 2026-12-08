// @effect-diagnostics nodeBuiltinImport:off -- APNs needs HTTP/2 and an ES256 signer; Effect has neither.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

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

/** Same shape the hosted relay sends, so the app's notification handler opens the thread. */
export function apnsAlertPayload(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly body: string;
  /** Approval and input requests are time-sensitive, so Siri announces them (e.g. in CarPlay). */
  readonly timeSensitive: boolean;
}) {
  return {
    aps: {
      alert: { title: input.title, body: input.body },
      sound: "default",
      "interruption-level": input.timeSensitive ? "time-sensitive" : "active",
      "thread-id": `${input.environmentId}/${input.threadId}`,
    },
    body: {
      environmentId: input.environmentId,
      threadId: input.threadId,
      deepLink: `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`,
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
