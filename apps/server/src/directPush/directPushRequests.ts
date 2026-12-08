// Fork-only (ATECHPCS): what an actionable notification or Live Activity button needs to answer
// a waiting thread's request without opening it.
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";

const MAX_TEXT_LENGTH = 200;
const MAX_OPTIONS = 6;
const MAX_OPTION_LENGTH = 60;

export type DirectPushRequest =
  | {
      readonly kind: "approval";
      /** The thread that owns the request: a waiting subagent's own thread, not its parent. */
      readonly threadId: ThreadId;
      readonly approvalRequestId: RuntimeRequestId;
      readonly approvalSummary: string;
    }
  | {
      readonly kind: "input";
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly question: string;
      readonly options: ReadonlyArray<string>;
    };

const oneLine = (text: string, maxLength: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxLength ? flat : `${flat.slice(0, maxLength - 1).trimEnd()}…`;
};

const APPROVAL_FALLBACK: Record<string, string> = {
  command: "Run a command",
  "file-read": "Read files",
  "file-change": "Change files",
  "mcp-elicitation": "Answer a tool's request",
  permission: "Grant a permission",
};

/**
 * Mirrors the client's derivePendingThreadRequests: a pending request and its card, read by
 * ProjectionStoreV2.getRuntimeResponseContext. Null when it cannot be answered from a button.
 */
export function directPushRequestFrom(input: {
  readonly threadId: ThreadId;
  readonly request: OrchestrationV2RuntimeRequest | undefined;
  readonly item: OrchestrationV2TurnItem | undefined;
}): DirectPushRequest | null {
  const { request, item } = input;
  if (request === undefined || request.status !== "pending") return null;
  if (request.responseCapability.type !== "live") return null;
  if (request.kind === "user_input") {
    if (item?.type !== "user_input_request" || item.requestId !== request.id) return null;
    const [first, ...rest] = item.questions;
    if (first === undefined) return null;
    const question = rest.length > 0 ? `${first.question} (+${rest.length} more)` : first.question;
    return {
      kind: "input",
      threadId: input.threadId,
      requestId: request.id,
      question: oneLine(question, MAX_TEXT_LENGTH),
      // A one-tap answer only fits a single, single-choice question.
      options:
        rest.length === 0 && first.multiSelect !== true
          ? first.options
              .slice(0, MAX_OPTIONS)
              .map((option) => oneLine(option.label, MAX_OPTION_LENGTH))
          : [],
    };
  }
  if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") return null;
  const card = item?.type === "approval_request" && item.requestId === request.id ? item : null;
  const summary =
    card?.prompt?.trim() ||
    card?.reason?.trim() ||
    (card?.appName ? `${APPROVAL_FALLBACK[request.kind]} (${card.appName})` : "") ||
    APPROVAL_FALLBACK[request.kind] ||
    "Approve the agent's request";
  return {
    kind: "approval",
    threadId: input.threadId,
    approvalRequestId: request.id,
    approvalSummary: oneLine(summary, MAX_TEXT_LENGTH),
  };
}
