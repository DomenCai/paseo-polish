// 分类和项目归属保存在主机上；同一个项目键共用一份归属。
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProjectInfo } from "../../shared/sidebar/assemble";
import { categoryColors, setProjectCategory, type Category } from "../../shared/sidebar/settings";
import { messages } from "../i18n";
import type { DescriptorStore } from "./descriptors";
import { CATEGORY_HEX } from "./look";
import { useAtlas } from "./use-atlas";

type Editor = { category: Category; creating: boolean; revision: string };

function Button({ theme, label, onPress, disabled, primary }: {
  theme: PluginTheme; label: string; onPress(): void; disabled?: boolean; primary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 12, paddingVertical: 7, borderRadius: 7,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2, opacity: disabled ? 0.4 : pressed ? 0.75 : 1,
      })}>
      <Text style={{ fontSize: 13, color: primary ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

function CategoryEditor({ editor, theme, saving, onClose, onSave }: {
  editor: Editor; theme: PluginTheme; saving: boolean; onClose(): void; onSave(category: Category | null): void;
}) {
  const { t } = useTranslation(messages);
  const [draft, setDraft] = useState(editor.category);
  const [deleting, setDeleting] = useState(false);
  const name = draft.name.trim();
  const emoji = draft.emoji.trim();
  const nameError = name.length > 40 ? t("sidebar.settings.categories.nameLong") : undefined;
  const emojiError = emoji.length > 16 ? t("sidebar.settings.categories.emojiLong") : undefined;
  return (
    <Modal open title={t(editor.creating ? "sidebar.settings.categories.add" : "sidebar.settings.categories.edit")}
      onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <Modal.Content>
        {deleting ? (
          <Text style={{ color: theme.colors.foreground }}>{t("sidebar.settings.categories.confirmDelete", { name: editor.category.name })}</Text>
        ) : (
          <SettingsCard>
            <SettingsInput label={t("sidebar.settings.categories.name")} initialValue={editor.category.name}
              placeholder={t("sidebar.settings.categories.namePlaceholder")} error={nameError}
              onChangeText={(name) => setDraft((value) => ({ ...value, name }))} />
            <SettingsInput label={t("sidebar.settings.categories.emoji")} initialValue={editor.category.emoji}
              placeholder={t("sidebar.settings.categories.emojiPlaceholder")} error={emojiError}
              onChangeText={(emoji) => setDraft((value) => ({ ...value, emoji }))} />
            <SettingsRow label={t("sidebar.settings.categories.color")}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 3, flexShrink: 1 }}>
                {categoryColors.map((color) => (
                  <Pressable key={color} accessibilityRole="radio" accessibilityLabel={t(`sidebar.settings.colors.${color}`)}
                    accessibilityState={{ checked: color === draft.color }}
                    onPress={() => setDraft((value) => ({ ...value, color }))}
                    style={{ padding: 3, borderRadius: 16, borderWidth: 2, borderColor: color === draft.color ? theme.colors.foreground : "transparent" }}>
                    <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: CATEGORY_HEX[color] }} />
                  </Pressable>
                ))}
              </View>
            </SettingsRow>
          </SettingsCard>
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {!editor.creating && !deleting && (
            <Button theme={theme} label={t("sidebar.settings.categories.deleteAction")} disabled={saving} onPress={() => setDeleting(true)} />
          )}
          <View style={{ flex: 1 }} />
          <Button theme={theme} label={t("sidebar.settings.categories.cancel")} disabled={saving} onPress={onClose} />
          <Button theme={theme} label={t(deleting ? "sidebar.settings.categories.deleteAction" : "sidebar.settings.save")}
            primary disabled={saving || (!deleting && (!name || !!nameError || !!emojiError))}
            onPress={() => onSave(deleting ? null : { ...draft, name, emoji })} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function CategorySettings({ theme, store }: { theme: PluginTheme; store: DescriptorStore }) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const atlas = useAtlas(store, true);
  const settings = atlas.librarySettings;
  const [editor, setEditor] = useState<Editor | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const byHost = useMemo(() => {
    const groups = new Map<string, ProjectInfo[]>();
    for (const project of [...atlas.projects.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      for (const { id } of project.hosts) {
        const group = groups.get(id);
        if (group) group.push(project);
        else groups.set(id, [project]);
      }
    }
    return groups;
  }, [atlas.projects]);

  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>{t("sidebar.settings.loading")}</Text>;
  if (settings.status !== "ready") return (
    <SettingsSection title={t("sidebar.settings.unreadable")}>
      <SettingsCard><SettingsAction label={settings.error} actionLabel={t("sidebar.settings.reload")} onPress={() => void settings.reload()} /></SettingsCard>
    </SettingsSection>
  );
  const { categories, manual } = settings.values;
  const openEditor = (category?: Category) => setEditor({
    category: category ?? { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, name: "", color: "gray", emoji: "" },
    creating: !category, revision: settings.revision,
  });
  const saveEditor = async (category: Category | null) => {
    if (!editor || settings.saving) return;
    const id = editor.category.id;
    const nextCategories = category
      ? editor.creating ? [...categories, category] : categories.map((entry) => entry.id === id ? category : entry)
      : categories.filter((entry) => entry.id !== id);
    const nextManual = category ? manual : Object.fromEntries(Object.entries(manual).filter(([, value]) => value !== id));
    if (await settings.save({ categories: nextCategories, manual: nextManual }, editor.revision)) setEditor(null);
    else toast.error(t("sidebar.settings.saveFailed"));
  };
  const assign = async (projectKey: string, categoryId: string) => {
    const ok = await settings.save(setProjectCategory(settings.values, projectKey, categoryId || null), settings.revision);
    if (!ok) toast.error(t("sidebar.picker.saveFailed"));
  };
  const options = [
    { label: t("sidebar.uncategorized"), value: "" },
    ...categories.map(({ id, emoji, name }) => ({ label: emoji ? `${emoji} ${name}` : name, value: id })),
  ];
  const online = atlas.hosts.filter(({ online }) => online);

  return (
    <>
      <SettingsSection title={t("sidebar.settings.categories.title")} info={t("sidebar.settings.categories.info")}>
        <SettingsCard>
          {categories.map((category) => (
            <Pressable key={category.id} accessibilityRole="button" accessibilityLabel={t("sidebar.settings.categories.editNamed", { name: category.name })}
              disabled={settings.saving} onPress={() => openEditor(category)}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 11, gap: 9, opacity: pressed ? 0.7 : 1 })}>
              <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: CATEGORY_HEX[category.color] }} />
              <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground }}>{category.emoji ? `${category.emoji} ` : ""}{category.name}</Text>
              <Icon name="Pencil" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" disabled={settings.saving || categories.length >= 50}
            onPress={() => openEditor()}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 11,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              opacity: settings.saving || categories.length >= 50 ? 0.4 : 1,
            })}>
            <Icon name="Plus" size={15} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>{t("sidebar.settings.categories.add")}</Text>
          </Pressable>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("sidebar.settings.preview.title")} info={t("sidebar.settings.preview.info")}>
        <SettingsCard>
          {!online.length && <SettingsRow label={t("sidebar.settings.preview.noHosts")} />}
          {online.map((host) => {
            const projects = byHost.get(host.id) ?? [];
            const open = expanded.has(host.id);
            return (
              <View key={host.id}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
                  onPress={() => setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(host.id)) next.delete(host.id); else next.add(host.id);
                    return next;
                  })}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12, paddingHorizontal: 14 }}>
                  <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontWeight: "600" }}>{host.label}</Text>
                  <Text style={{ color: theme.colors.foregroundMuted }}>{projects.length}</Text>
                </Pressable>
                {open && (
                  <View style={{ paddingLeft: 12 }}>
                    {!projects.length && <SettingsRow label={t(host.loaded ? "sidebar.settings.preview.none" : "sidebar.settings.preview.loading")} />}
                    {projects.map((project) => (
                      <SettingsSelect key={project.key} label={project.name} hint={project.remote ?? project.path}
                        value={project.categoryId ?? ""} options={options} disabled={settings.saving || !categories.length}
                        onValueChange={(categoryId) => void assign(project.key, categoryId)} />
                    ))}
                  </View>
                )}
              </View>
            );
          })}
        </SettingsCard>
      </SettingsSection>
      {editor && <CategoryEditor editor={editor} theme={theme} saving={settings.saving} onClose={() => setEditor(null)} onSave={(value) => void saveEditor(value)} />}
    </>
  );
}
