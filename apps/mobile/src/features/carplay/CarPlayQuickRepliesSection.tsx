import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { TextInput, View } from "react-native";

import { SettingsSection } from "../settings/components/SettingsSection";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { isCarPlayBuild } from "./carPlayBuild";
import { quickReplies } from "./carPlayThreads";

/** Fork builds: the replies CarPlay offers under Quick reply, one per line. */
export function CarPlayQuickRepliesSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (!isCarPlayBuild() || !AsyncResult.isSuccess(preferences)) return null;
  const replies = quickReplies(preferences.value.carPlayQuickReplies);
  return (
    <SettingsSection
      title={gt`CarPlay quick replies`}
      footer={gt`One reply per line. CarPlay offers them when you reply to a thread.`}
    >
      <View className="bg-grouped-card px-4 py-3">
        <TextInput
          accessibilityLabel={gt`CarPlay quick replies`}
          multiline
          autoCapitalize="none"
          defaultValue={replies.join("\n")}
          onEndEditing={(event) =>
            void savePreferences({
              carPlayQuickReplies: event.nativeEvent.text
                .split("\n")
                .map((reply) => reply.trim())
                .filter(Boolean),
            })
          }
          className="min-h-24 text-foreground"
        />
      </View>
    </SettingsSection>
  );
}
