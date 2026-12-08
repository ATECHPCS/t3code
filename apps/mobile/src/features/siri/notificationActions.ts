import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { approve, describeApproval, threadTitle, type AnswerTarget } from "./quickAnswers";
import { APPROVE_ACTION } from "./quickAnswerPayload";

// The server picks these by `aps.category`; the payload's `body` carries `kind`,
// `approvalRequestId` and `approvalSummary` (approval), `requestId`, `question` and `options`
// (input), and the ids of the thread that owns the request.
export const NOTIFICATION_CATEGORY = {
  approval: "T3_APPROVAL",
  input: "T3_INPUT",
  done: "T3_DONE",
} as const;

/** Handled natively (modules/t3-siri, T3QuickActions.swift), also when the app was killed. */
export const BACKGROUND_ACTIONS: ReadonlySet<string> = new Set(["t3.deny", "t3.reply"]);
export const OPEN_ACTION = "t3.open";

/**
 * Categories are static on iOS, so a question's options can't become buttons; its Reply field
 * takes an option by name (matched like a spoken answer) or free text, and Open shows them all.
 */
export async function registerNotificationCategories(): Promise<void> {
  const replyAction: Notifications.NotificationAction = {
    identifier: "t3.reply",
    buttonTitle: m(msg({ context: "verb, replies to a thread" })`Reply`),
    textInput: {
      submitButtonTitle: m(msg({ context: "verb, sends the message" })`Send`),
      placeholder: m(msg("Reply to the agent")),
    },
    options: { opensAppToForeground: false, isAuthenticationRequired: true },
  };
  await Promise.all([
    Notifications.setNotificationCategoryAsync(NOTIFICATION_CATEGORY.approval, [
      {
        identifier: APPROVE_ACTION,
        buttonTitle: m(msg("Review and approve")),
        options: { opensAppToForeground: true, isAuthenticationRequired: true },
      },
      {
        identifier: "t3.deny",
        buttonTitle: m(msg({ context: "verb, denies a request" })`Deny`),
        options: {
          opensAppToForeground: false,
          isAuthenticationRequired: true,
          isDestructive: true,
        },
      },
    ]),
    Notifications.setNotificationCategoryAsync(NOTIFICATION_CATEGORY.input, [
      replyAction,
      {
        identifier: OPEN_ACTION,
        buttonTitle: m(msg({ context: "verb, opens a thread" })`Open`),
        options: { opensAppToForeground: true },
      },
    ]),
    Notifications.setNotificationCategoryAsync(NOTIFICATION_CATEGORY.done, [replyAction]),
  ]);
}

/**
 * The second step of every approval from outside the thread screen: the live request's
 * read-back (not the notification's copy, which may be stale), then Approve.
 */
export async function confirmApproval(target: AnswerTarget, requestId: string | null) {
  const failed = (error: unknown) =>
    Dialog.alert(
      m(msg("Couldn't approve")),
      error instanceof Error && error.message ? error.message : m(msg("Something went wrong.")),
    );
  let described: Awaited<ReturnType<typeof describeApproval>>;
  try {
    described = await describeApproval(target, requestId ?? undefined);
  } catch (error) {
    failed(error);
    return;
  }
  if ("refusal" in described) {
    Dialog.alert(m(msg("Nothing to approve")), described.refusal);
    return;
  }
  const title = threadTitle(target);
  Dialog.confirm({
    title: title ? m(msg`Approve in ${{ title }}?`) : m(msg("Approve this request?")),
    message: described.readBack,
    confirmText: m(msg({ context: "verb, approves a request" })`Approve`),
    onConfirm: () => {
      approve(target, described.requestId).catch(failed);
    },
  });
}
