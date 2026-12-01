import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { preferences, type Preferences } from "../../shared/preferences";

// 设置页由骨架阶段写好，V1/V2 只在各自选项的文案或提示上做小改，避免并行冲突。

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  if (settings.status !== "ready") return null;
  const values = settings.values;
  const update = (patch: Partial<Preferences>) =>
    void settings.save({ ...values, ...patch }, settings.revision);
  const pluginGrouping = values.grouping === "plugin";
  const pluginOnlyHint = pluginGrouping ? undefined : "仅在「插件分组」下生效";

  return (
    <>
      <SettingsSection title="外观">
        <SettingsCard>
          <SettingsSelect
            label="界面骨架"
            hint="配色在 设置 → 外观 里另选（T3 Dark、Claude Light、Blue Topaz 亮暗）；骨架决定圆角、密度、工具组展开样式和回复排版"
            value={values.skeleton}
            options={[
              { label: "T3（紧凑工作台）", value: "t3" },
              { label: "Claude（舒展阅读）", value: "claude" },
              { label: "Blue Topaz（笔记式排版）", value: "blue-topaz" },
            ]}
            onValueChange={(skeleton) => update({ skeleton: skeleton as Preferences["skeleton"] })}
          />
          <SettingsSwitch
            label="桌面样式层"
            hint="只在 Mac 桌面和网页生效；Paseo 升级后样式异常时可一键关闭"
            value={values.cssLayer}
            onValueChange={(cssLayer) => update({ cssLayer })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="工作过程">
        <SettingsCard>
          <SettingsSelect
            label="工具调用合并"
            hint="实验性：运行中显示当前步骤。每个打开的会话会额外拉取一次时间线并保持订阅，新调用可能短暂单独成行，收起内容 Ctrl+F 搜不到，需将聊天显示设为「完整」"
            value={values.grouping}
            options={[
              { label: "Paseo 原生分组（稳定）", value: "native" },
              { label: "插件分组（实验性）", value: "plugin" },
            ]}
            onValueChange={(grouping) => update({ grouping: grouping as Preferences["grouping"] })}
          />
          <SettingsSelect
            label="思考过程"
            hint={pluginGrouping ? "输出期间只显示“Thinking…”，完成后收起；收起的思考内容 Ctrl+F 搜不到" : pluginOnlyHint}
            disabled={!pluginGrouping}
            value={values.thinking}
            options={[
              { label: "并入工具组", value: "grouped" },
              { label: "单独一行", value: "separate" },
            ]}
            onValueChange={(thinking) => update({ thinking: thinking as Preferences["thinking"] })}
          />
          <SettingsSelect
            label="轮次折叠"
            hint={pluginGrouping ? "Codex 风折叠的中间回复与工作过程 Ctrl+F 搜不到" : pluginOnlyHint}
            disabled={!pluginGrouping}
            value={values.turnFold}
            options={[
              { label: "Claude 风：保留全部回复段落", value: "claude" },
              { label: "Codex 风：完成后只留最后回复", value: "codex" },
            ]}
            onValueChange={(turnFold) => update({ turnFold: turnFold as Preferences["turnFold"] })}
          />
          <SettingsSwitch
            label="失败的工具调用单独显示"
            hint="开启后，失败的调用会单独成行并可展开查看错误和输出（原生分组下会在此处断开工具组）"
            value={values.surfaceFailures}
            onValueChange={(surfaceFailures) => update({ surfaceFailures })}
          />
          <SettingsRow label="Paseo 聊天显示">
            <Text style={{ color: theme.colors.foregroundMuted }}>
              {pluginGrouping
                ? "插件分组下请把 设置 → 聊天 → 聊天显示 设为「完整」，折叠由本插件负责。"
                : "原生分组下的折叠由 设置 → 聊天 → 聊天显示 控制：Claude 风选「折叠工具调用」，Codex 风选「折叠轮次」。"}
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
