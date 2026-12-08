import Constants from "expo-constants";
import * as Linking from "expo-linking";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { m } from "../../i18n/messages";
import { syncDirectPushRegistration } from "../agent-awareness/directPush";
import { getSiriModule, type SiriNativeEvents, type SiriNativeModule } from "../../native/siri";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import {
  answerableShellsAtom,
  approve,
  deny,
  describeApproval,
  readWaitingThreads,
  reply,
  resolveTarget,
  threadTitle,
  waitFor,
} from "./quickAnswers";
import { spokenWaitingSummary, waitingThreadDetail } from "./waitingThreads";
import {
  BACKGROUND_ACTIONS,
  confirmApproval,
  registerNotificationCategories,
} from "./notificationActions";
import { approvalReviewFromResponse, approvalReviewFromUrl } from "./quickAnswerPayload";
import { setQuickAnswerResponseHandler } from "../agent-awareness/notificationNavigation";
import { whenRootNavigationReady } from "../../lib/rootNavigation";

/** Fork builds answer from outside the app: Siri, notification actions and the Live Activity. */
export function isQuickAnswerBuild(): boolean {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.siri === true;
}

let published = "";

function publish(native: SiriNativeModule) {
  const threads = readWaitingThreads().map((thread) => ({
    key: thread.key,
    title: thread.title,
    state: thread.state,
    detail: waitingThreadDetail(thread),
  }));
  const serialized = JSON.stringify(threads);
  if (serialized === published) return;
  published = serialized;
  void native.setWaitingThreads(threads);
}

/**
 * Answers a request from the native side: an App Intent, a notification action or a Live
 * Activity button. `spoken` is what Siri says, or what a failed background action reports.
 */
export async function answerNativeRequest(
  request: SiriNativeEvents["onSiriRequest"],
): Promise<Readonly<Record<string, string>>> {
  if (request.kind === "syncLiveActivity") {
    await syncDirectPushRegistration();
    return {};
  }
  if (request.kind === "summary") {
    // A background launch shows cached rows first; give the connections a moment.
    await waitFor(answerableShellsAtom, (shells) => shells.length > 0, 3_000);
    return { spoken: spokenWaitingSummary(readWaitingThreads()) };
  }
  const target = await resolveTarget(request);
  const requestId = request.requestId || undefined;
  switch (request.kind) {
    case "describeApproval": {
      const described = await describeApproval(target, requestId);
      if ("refusal" in described) return { spoken: described.refusal };
      const title = threadTitle(target);
      return {
        requestId: described.requestId,
        spoken: title ? `${title}. ${described.readBack}` : described.readBack,
      };
    }
    case "approve":
      if (!requestId) throw new Error(m(msg("That approval was already answered.")));
      return { spoken: await approve(target, requestId) };
    case "deny":
      return { spoken: await deny(target, requestId) };
    case "reply":
      return { spoken: await reply(target, request.text, requestId) };
  }
}

/** The Live Activity's Approve link asks for the confirm once the thread is on screen. */
function reviewApprovalLink(url: string | null) {
  const review = url ? approvalReviewFromUrl(url) : null;
  if (review) whenRootNavigationReady(() => void confirmApproval(review.target, review.requestId));
}

/**
 * Fork builds only: keeps Siri's thread cache current, registers the notification actions, and
 * answers requests from Siri, notification actions and the Live Activity.
 */
export function installSiri(): () => void {
  const native = isQuickAnswerBuild() ? getSiriModule() : null;
  if (!native) return () => {};
  registerNotificationCategories().catch((error: unknown) => {
    console.warn("[quick-answers] failed to register notification actions", error);
  });
  setQuickAnswerResponseHandler((response, firstSeen) => {
    // Deny and Reply were answered natively (T3QuickActions.swift) without opening a thread.
    if (BACKGROUND_ACTIONS.has(response.actionIdentifier)) return true;
    const review = approvalReviewFromResponse(response);
    if (review && firstSeen) {
      whenRootNavigationReady(() => void confirmApproval(review.target, review.requestId));
    }
    return false;
  });
  void Linking.getInitialURL().then(reviewApprovalLink);
  const linkSubscription = Linking.addEventListener("url", ({ url }) => reviewApprovalLink(url));
  publish(native);
  const unsubscribers = [
    appAtomRegistry.subscribe(answerableShellsAtom, () => publish(native)),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => publish(native)),
  ];
  const subscription = native.addListener("onSiriRequest", (request) => {
    answerNativeRequest(request).then(
      (result) => native.resolveRequest(request.id, result, null),
      (error: unknown) =>
        native.resolveRequest(
          request.id,
          null,
          error instanceof Error && error.message ? error.message : m(msg("Something went wrong.")),
        ),
    );
  });
  void native.markReady();
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    subscription.remove();
    linkSubscription.remove();
    setQuickAnswerResponseHandler(null);
  };
}
