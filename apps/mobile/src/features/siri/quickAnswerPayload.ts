import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type * as Notifications from "expo-notifications";

/** A thread an answer from outside the app goes to. */
export interface AnswerTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** Opens the app to a read-back and a confirm: approve never fires on one tap. */
export const APPROVE_ACTION = "t3.approve";

/** The thread and request an approval notification names, for Review and approve. */
export function approvalReviewFromResponse(response: Notifications.NotificationResponse): {
  readonly target: AnswerTarget;
  readonly requestId: string | null;
} | null {
  if (response.actionIdentifier !== APPROVE_ACTION) return null;
  const data = response.notification.request.content.data as Record<string, unknown> | undefined;
  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId !== "string" || typeof threadId !== "string") return null;
  const requestId = data?.approvalRequestId;
  return {
    target: {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    },
    requestId: typeof requestId === "string" && requestId.length > 0 ? requestId : null,
  };
}

/**
 * The Live Activity's Approve link: the row's (top-level) thread link with `t3approve` naming the
 * request and `t3approveThread` the thread that owns it (a subagent's child), so the app opens on
 * the thread and asks for the confirm there.
 */
export function approvalReviewFromUrl(url: string): {
  readonly target: AnswerTarget;
  readonly requestId: string;
} | null {
  const match =
    /^[a-z][\w+.-]*:\/\/\/?threads\/([^/?#]+)\/([^/?#]+)\/?\?(?:[^#]*&)?t3approve=([^&#]+)/i.exec(
      url,
    );
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const owner = /[?&]t3approveThread=([^&#]+)/.exec(url)?.[1];
  try {
    return {
      target: {
        environmentId: EnvironmentId.make(decodeURIComponent(match[1])),
        threadId: ThreadId.make(decodeURIComponent(owner ?? match[2])),
      },
      requestId: decodeURIComponent(match[3]),
    };
  } catch {
    return null;
  }
}
