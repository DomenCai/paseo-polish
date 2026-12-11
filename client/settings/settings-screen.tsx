import { useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  HEX_COLOR,
  preferences,
  sidebarFields,
  type Preferences,
  type SidebarPreferences,
  type StyleOptions,
} from "../../shared/preferences";
import { recentWindows, type RecentWindow } from "../../shared/sidebar/sections";
import { statuses } from "../../shared/sidebar/tree";
import { messages } from "../i18n";
import { currentStyleOptions } from "../look/tokens";
import { CategorySettings } from "../sidebar/category-settings";
import type { DescriptorStore } from "../sidebar/descriptors";
import { selectSettingsTab, tabLabels, useSettingsTab, type SettingsTab } from "./tabs";
import { AccentSwatches } from "./accent-swatches";

// 界面用自己的选项名称，见 docs/design.md「设置项」。

const RECENT_LIMITS = [3, 5, 8, 10, 15, 20];
const tabIcons = { appearance: "Palette", sidebar: "PanelLeft", categories: "Tags" } as const;

export function SettingsScreen({ theme, store }: PluginSurfaceProps & { store: DescriptorStore }) {
  const tab = useSettingsTab();
  const settings = useSettings(preferences);
  const { t } = useTranslation(messages);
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
  const mergedOnlyHint = merged ? undefined : t("settings.mergedOnly");
  const sidebar = values.sidebar;
  const updateSidebar = (patch: Partial<SidebarPreferences>) => update({ sidebar: { ...sidebar, ...patch } });
  const recentLimits = [...new Set([...RECENT_LIMITS, sidebar.recentLimit])].sort((a, b) => a - b);

  return (
    <>
      <View accessibilityRole="tablist" style={{
        alignSelf: "flex-start", flexDirection: "row", maxWidth: "100%", padding: 2,
        marginBottom: 16, borderRadius: 20, backgroundColor: theme.colors.surface1,
      }}>
        {(Object.keys(tabLabels) as SettingsTab[]).map((key) => (
          <Pressable
            key={key}
            accessibilityRole="tab"
            accessibilityLabel={t(tabLabels[key])}
            accessibilityState={{ selected: tab === key }}
            onPress={() => selectSettingsTab(key)}
            style={{
              flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, flexShrink: 1,
              paddingHorizontal: 10, paddingVertical: 4, borderRadius: 18, borderWidth: 1,
              borderColor: tab === key ? theme.colors.border : "transparent",
              backgroundColor: tab === key ? theme.colors.surface2 : "transparent",
            }}
          >
            <Icon name={tabIcons[key]} size={14} color={tab === key ? theme.colors.foreground : theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 13, color: tab === key ? theme.colors.foreground : theme.colors.foregroundMuted }}>
              {t(tabLabels[key])}
            </Text>
          </Pressable>
        ))}
      </View>
      {tab === "appearance" && (
        <>
          <SettingsSection title={t("settings.appearance")}>
            <SettingsCard>
              <SettingsSelect
                label={t("settings.style.label")}
                hint={t("settings.style.hint")}
                value={values.style}
                options={[
                  { label: t("settings.style.compact"), value: "compact" },
                  { label: t("settings.style.comfortable"), value: "comfortable" },
                  { label: t("settings.style.notes"), value: "notes" },
                  { label: t("settings.style.custom"), value: "custom" },
                ]}
                onValueChange={(style) => selectStyle(style as Preferences["style"])}
              />
              {custom ? (
                <>
                  <SettingsSelect
                    label={t("settings.lineHeight.label")}
                    value={custom.lineHeight}
                    options={[
                      { label: t("settings.lineHeight.tight"), value: "tight" },
                      { label: t("settings.lineHeight.standard"), value: "standard" },
                      { label: t("settings.lineHeight.relaxed"), value: "relaxed" },
                    ]}
                    onValueChange={(lineHeight) => updateCustom({ lineHeight: lineHeight as StyleOptions["lineHeight"] })}
                  />
                  <SettingsSelect
                    label={t("settings.radius.label")}
                    hint={t("settings.radius.hint")}
                    value={custom.radius}
                    options={[
                      { label: t("settings.radius.small"), value: "small" },
                      { label: t("settings.radius.medium"), value: "medium" },
                      { label: t("settings.radius.large"), value: "large" },
                    ]}
                    onValueChange={(radius) => updateCustom({ radius: radius as StyleOptions["radius"] })}
                  />
                  <SettingsSelect
                    label={t("settings.density.label")}
                    hint={t("settings.density.hint")}
                    value={custom.density}
                    options={[
                      { label: t("settings.density.compact"), value: "compact" },
                      { label: t("settings.density.relaxed"), value: "relaxed" },
                    ]}
                    onValueChange={(density) => updateCustom({ density: density as StyleOptions["density"] })}
                  />
                  <SettingsSwitch
                    label={t("settings.dividers.label")}
                    hint={t("settings.dividers.hint")}
                    value={custom.dividers}
                    onValueChange={(dividers) => updateCustom({ dividers })}
                  />
                  <SettingsSelect
                    label={t("settings.markdown.label")}
                    hint={t("settings.markdown.hint")}
                    value={custom.markdown}
                    options={[
                      { label: t("settings.markdown.plain"), value: "plain" },
                      { label: t("settings.markdown.notes"), value: "notes" },
                    ]}
                    onValueChange={(markdown) => updateCustom({ markdown: markdown as StyleOptions["markdown"] })}
                  />
                </>
              ) : null}
              {values.style === "notes" || values.style === "custom" ? (
                <>
                  <SettingsRow label={t("settings.replyAccent.label")} hint={t("settings.replyAccent.hint")}>
                    <AccentSwatches
                      theme={theme}
                      value={values.replyAccent}
                      customAccent={values.customAccent}
                      labelOf={(accent) => t(`settings.replyAccent.${accent}`)}
                      onChange={(replyAccent) => update({ replyAccent })}
                    />
                  </SettingsRow>
                  {values.replyAccent === "custom" ? (
                    <CustomAccentInput value={values.customAccent} onChange={(customAccent) => update({ customAccent })} />
                  ) : null}
                </>
              ) : null}
              <SettingsSwitch
                label={t("settings.wrapLines.label")}
                hint={t("settings.wrapLines.hint")}
                value={values.wrapLines}
                onValueChange={(wrapLines) => update({ wrapLines })}
              />
              <SettingsSwitch
                label={t("settings.cssLayer.label")}
                hint={t("settings.cssLayer.hint")}
                value={values.cssLayer}
                onValueChange={(cssLayer) => update({ cssLayer })}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t("settings.work")}>
            <SettingsCard>
              <SettingsSwitch
                label={t("settings.mergeTools.label")}
                hint={t("settings.mergeTools.hint")}
                value={merged}
                onValueChange={(mergeTools) => update({ mergeTools })}
              />
              {merged ? (
                <SettingsSelect
                  label={t("settings.expandStyle.label")}
                  hint={t("settings.expandStyle.hint")}
                  value={values.expandStyle}
                  options={[
                    { label: t("settings.expandStyle.rail"), value: "rail" },
                    { label: t("settings.expandStyle.card"), value: "card" },
                  ]}
                  onValueChange={(expandStyle) => update({ expandStyle: expandStyle as Preferences["expandStyle"] })}
                />
              ) : null}
              <SettingsSwitch
                label={t("settings.shortenPaths.label")}
                hint={merged ? t("settings.shortenPaths.hint") : mergedOnlyHint}
                disabled={!merged}
                value={values.shortenPaths}
                onValueChange={(shortenPaths) => update({ shortenPaths })}
              />
              <SettingsSelect
                label={t("settings.thinking.label")}
                hint={merged ? t("settings.thinking.hint") : mergedOnlyHint}
                disabled={!merged}
                value={values.thinking}
                options={[
                  { label: t("settings.thinking.grouped"), value: "grouped" },
                  { label: t("settings.thinking.separate"), value: "separate" },
                ]}
                onValueChange={(thinking) => update({ thinking: thinking as Preferences["thinking"] })}
              />
              <SettingsSelect
                label={t("settings.turnFold.label")}
                hint={merged ? t("settings.turnFold.hint") : mergedOnlyHint}
                disabled={!merged}
                value={values.turnFold}
                options={[
                  { label: t("settings.turnFold.keep"), value: "keep" },
                  { label: t("settings.turnFold.final"), value: "final" },
                ]}
                onValueChange={(turnFold) => update({ turnFold: turnFold as Preferences["turnFold"] })}
              />
              <SettingsRow label={t("settings.chatDisplay.label")}>
                <Text style={{ color: theme.colors.foregroundMuted }}>
                  {t(merged ? "settings.chatDisplay.merged" : "settings.chatDisplay.native")}
                </Text>
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>
        </>
      )}
      {tab === "sidebar" && (
        <>
          <SettingsSection title={t("sidebar.settings.title")} info={t("sidebar.settings.info")}>
            <SettingsCard>
              <SettingsSelect<RecentWindow>
                label={t("sidebar.settings.recentWindow.label")}
                hint={t("sidebar.settings.recentWindow.hint")}
                value={sidebar.recentWindow}
                options={recentWindows.map((window) => ({ label: t(`sidebar.settings.recentWindow.${window}`), value: window }))}
                onValueChange={(recentWindow) => updateSidebar({ recentWindow })}
              />
              <SettingsSelect
                label={t("sidebar.settings.recentLimit.label")}
                hint={t("sidebar.settings.recentLimit.hint")}
                disabled={sidebar.recentWindow === "off"}
                value={String(sidebar.recentLimit)}
                options={recentLimits.map((limit) => ({ label: String(limit), value: String(limit) }))}
                onValueChange={(limit) => updateSidebar({ recentLimit: Number(limit) })}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t("sidebar.settings.fields.title")} info={t("sidebar.settings.fields.info")}>
            <SettingsCard>
              {sidebarFields.map((field) => (
                <SettingsSwitch
                  key={field}
                  label={t(`sidebar.settings.fields.${field}`)}
                  hint={field === "branch" ? t("sidebar.settings.fields.branchHint") : undefined}
                  value={sidebar.fields[field]}
                  onValueChange={(on) => updateSidebar({ fields: { ...sidebar.fields, [field]: on } })}
                />
              ))}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t("sidebar.settings.statusIcons.title")} info={t("sidebar.settings.statusIcons.info")}>
            <SettingsCard>
              {statuses.map((status) => (
                <SettingsSwitch
                  key={status}
                  label={t(`sidebar.status.${status}`)}
                  value={sidebar.statusIcons.includes(status)}
                  onValueChange={(on) =>
                    updateSidebar({ statusIcons: on ? [...sidebar.statusIcons, status] : sidebar.statusIcons.filter((entry) => entry !== status) })
                  }
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        </>
      )}
      {tab === "categories" && <CategorySettings theme={theme} store={store} />}
    </>
  );
}

/** 自定义强调色输入：可省略 #，合法时立即保存，不合法时提示且不保存。 */
function CustomAccentInput({ value, onChange }: { value: string; onChange(value: string): void }) {
  const { t } = useTranslation(messages);
  const [invalid, setInvalid] = useState(false);
  return (
    <SettingsInput
      label={t("settings.customAccent.label")}
      hint={t("settings.customAccent.hint")}
      error={invalid ? t("settings.customAccent.invalid") : null}
      initialValue={value}
      placeholder="#7aa2f7"
      onChangeText={(text) => {
        const trimmed = text.trim();
        const hex = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
        const valid = HEX_COLOR.test(hex);
        setInvalid(!valid && trimmed !== "");
        if (valid) onChange(hex.toLowerCase());
      }}
    />
  );
}
