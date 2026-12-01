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
import { preferences, type Preferences, type StyleOptions } from "../../shared/preferences";
import { currentStyleOptions } from "../look/tokens";

// 选项命名见 docs/design.md「设置项」：界面上不出现 T3 / Claude / Codex / Blue Topaz 这些产品名。

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  if (settings.status !== "ready") return null;
  const values = settings.values;
  const update = (patch: Partial<Preferences>) =>
    void settings.save({ ...values, ...patch }, settings.revision);
  const custom = values.style === "custom" ? currentStyleOptions(values) : null;
  const updateCustom = (patch: Partial<StyleOptions>) => {
    if (custom) update({ customStyle: { ...custom, ...patch } });
  };
  const selectStyle = (style: Preferences["style"]) =>
    // 第一次选自定义时，用切换前那套预设的值作为起点
    update(style === "custom" ? { style, customStyle: values.customStyle ?? currentStyleOptions(values) } : { style });
  const merged = values.mergeTools;
  const mergedOnlyHint = merged ? undefined : "仅在合并工具调用时生效";

  return (
    <>
      <SettingsSection title="外观">
        <SettingsCard>
          <SettingsSelect
            label="排版风格"
            hint="配色在 设置 → 外观 里另选（深墨、炭灰、暖纸、素白）；排版风格决定正文行高、圆角、密度、分隔线和 Markdown 样式"
            value={values.style}
            options={[
              { label: "紧凑", value: "compact" },
              { label: "舒展", value: "comfortable" },
              { label: "笔记", value: "notes" },
              { label: "自定义", value: "custom" },
            ]}
            onValueChange={(style) => selectStyle(style as Preferences["style"])}
          />
          {custom ? (
            <>
              <SettingsSelect
                label="正文行高"
                value={custom.lineHeight}
                options={[
                  { label: "紧凑", value: "tight" },
                  { label: "标准", value: "standard" },
                  { label: "宽松", value: "relaxed" },
                ]}
                onValueChange={(lineHeight) => updateCustom({ lineHeight: lineHeight as StyleOptions["lineHeight"] })}
              />
              <SettingsSelect
                label="界面圆角"
                hint="输入框、消息气泡、控件和行内代码"
                value={custom.radius}
                options={[
                  { label: "小", value: "small" },
                  { label: "中", value: "medium" },
                  { label: "大", value: "large" },
                ]}
                onValueChange={(radius) => updateCustom({ radius: radius as StyleOptions["radius"] })}
              />
              <SettingsSelect
                label="界面密度"
                hint="工作行的行高，以及输入框和消息气泡的内边距"
                value={custom.density}
                options={[
                  { label: "紧凑", value: "compact" },
                  { label: "宽松", value: "relaxed" },
                ]}
                onValueChange={(density) => updateCustom({ density: density as StyleOptions["density"] })}
              />
              <SettingsSwitch
                label="区域分隔线"
                hint="关闭后以留白和明暗区分，输入框阴影更柔，消息气泡不描边"
                value={custom.dividers}
                onValueChange={(dividers) => updateCustom({ dividers })}
              />
              <SettingsSelect
                label="Markdown 样式"
                hint="笔记：彩色标题、强调色引用块、斑马纹表格、加粗行内代码"
                value={custom.markdown}
                options={[
                  { label: "简约", value: "plain" },
                  { label: "笔记", value: "notes" },
                ]}
                onValueChange={(markdown) => updateCustom({ markdown: markdown as StyleOptions["markdown"] })}
              />
            </>
          ) : null}
          <SettingsSwitch
            label="桌面样式层"
            hint="只在 Mac 桌面和网页生效；Paseo 升级后样式异常时可一键关闭。行高、Markdown 样式和分隔线只在这一层里生效"
            value={values.cssLayer}
            onValueChange={(cssLayer) => update({ cssLayer })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="工作过程">
        <SettingsCard>
          <SettingsSwitch
            label="合并工具调用"
            hint="打开：插件自己合并工作过程，运行中显示当前步骤（实验性；每个打开的会话会额外拉取一次时间线并保持订阅，收起内容 Ctrl+F 搜不到）。关闭：用 Paseo 原生分组"
            value={merged}
            onValueChange={(mergeTools) => update({ mergeTools })}
          />
          {merged ? (
            <SettingsSelect
              label="展开样式"
              hint="卡片：细边框与行分隔线，不带图标。竖线：无框，左侧细线，带步骤图标"
              value={values.expandStyle}
              options={[
                { label: "竖线", value: "rail" },
                { label: "卡片", value: "card" },
              ]}
              onValueChange={(expandStyle) => update({ expandStyle: expandStyle as Preferences["expandStyle"] })}
            />
          ) : null}
          <SettingsSelect
            label="思考过程"
            hint={merged ? "输出期间只显示“Thinking…”，完成后收起；收起的思考内容 Ctrl+F 搜不到" : mergedOnlyHint}
            disabled={!merged}
            value={values.thinking}
            options={[
              { label: "并入工具组", value: "grouped" },
              { label: "单独一行", value: "separate" },
            ]}
            onValueChange={(thinking) => update({ thinking: thinking as Preferences["thinking"] })}
          />
          <SettingsSelect
            label="轮次折叠"
            hint={merged ? "「只留最后回复」折叠起来的中间回复与工作过程 Ctrl+F 搜不到" : mergedOnlyHint}
            disabled={!merged}
            value={values.turnFold}
            options={[
              { label: "保留全部回复段落", value: "keep" },
              { label: "完成后只留最后回复", value: "final" },
            ]}
            onValueChange={(turnFold) => update({ turnFold: turnFold as Preferences["turnFold"] })}
          />
          <SettingsRow label="Paseo 聊天显示">
            <Text style={{ color: theme.colors.foregroundMuted }}>
              {merged
                ? "合并工具调用时请把 设置 → 聊天 → 聊天显示 设为「完整」，折叠由本插件负责。"
                : "原生分组下的折叠由 设置 → 聊天 → 聊天显示 控制：保留全部回复段落选「折叠工具调用」，只留最后回复选「折叠轮次」。"}
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
