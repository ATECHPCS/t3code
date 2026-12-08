import { addPushToStartTokenListener } from "expo-widgets";

import AgentActivity, { type AgentActivityProps } from "../../widgets/AgentActivity";

export function dismissEndedAgentLiveActivities() {
  AgentActivity.dismissEnded();
}

export function getAgentLiveActivities() {
  return AgentActivity.getInstances();
}

export function startAgentLiveActivity(props: AgentActivityProps, staleDate?: Date) {
  return AgentActivity.start(props, undefined, staleDate);
}

/** Push-to-start (iOS 17.2+): expo-widgets reports the current token first, then each new one. */
export function addAgentPushToStartTokenListener(listener: (token: string) => void) {
  return addPushToStartTokenListener((event) => {
    if (event.activityPushToStartToken) listener(event.activityPushToStartToken);
  });
}
