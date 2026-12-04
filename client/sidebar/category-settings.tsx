// Polish 设置页「侧边栏」下的分类、规则和项目预览。分类与规则存在主机上（shared/sidebar/settings.ts 的 library）。
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { createClassifier } from "../../shared/sidebar/classify";
import { categoryColors, ruleKinds, type Category, type CategoryColor, type Rule, type RuleKind } from "../../shared/sidebar/settings";
import { messages } from "../i18n";
import type { DescriptorStore } from "./descriptors";
import { useAtlas } from "./use-atlas";

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

interface Draft {
  categories: Category[];
  rules: Rule[];
}

function SmallButton({ theme, label, onPress, disabled }: { theme: PluginTheme; label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, opacity: disabled ? 0.4 : 1 }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}

export function CategorySettings({ theme, store }: { theme: PluginTheme; store: DescriptorStore }) {
  const { t } = useTranslation(messages);
  const atlas = useAtlas(store);
  const toast = useToast();
  const settings = atlas.librarySettings;
  // A draft keeps typing local; Save writes it against the revision it started from.
  const [draft, setDraft] = useState<{ base: string; value: Draft } | null>(null);
  // Inputs own their text; a new epoch remounts them after a save or discard.
  const [epoch, setEpoch] = useState(0);
  const resetDraft = () => {
    setDraft(null);
    setEpoch((value) => value + 1);
  };
  const ready = settings.status === "ready";
  const current: Draft = draft?.value ?? { categories: atlas.library.categories, rules: atlas.library.rules };
  const dirty = draft !== null;

  const edit = (change: (value: Draft) => Draft) => {
    if (!ready) return;
    setDraft((previous) => ({ base: previous?.base ?? settings.revision, value: change(previous?.value ?? current) }));
  };
  const setCategory = (id: string, patch: Partial<Category>) =>
    edit((value) => ({ ...value, categories: value.categories.map((category) => (category.id === id ? { ...category, ...patch } : category)) }));
  const setRule = (id: string, patch: Partial<Rule>) =>
    edit((value) => ({ ...value, rules: value.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)) }));
  const moveRule = (index: number, delta: number) =>
    edit((value) => {
      const rules = [...value.rules];
      const [rule] = rules.splice(index, 1);
      rules.splice(index + delta, 0, rule);
      return { ...value, rules };
    });

  const problems = useMemo(() => {
    const list: string[] = [];
    current.categories.forEach((category, index) => {
      const args = { index: index + 1 };
      if (!category.name.trim()) list.push(t("sidebar.settings.problems.categoryName", args));
      if (category.name.trim().length > 40) list.push(t("sidebar.settings.problems.categoryNameLong", args));
      if (category.emoji.trim().length > 16) list.push(t("sidebar.settings.problems.categoryEmojiLong", args));
    });
    current.rules.forEach((rule, index) => {
      const args = { index: index + 1 };
      if (!rule.pattern.trim()) list.push(t("sidebar.settings.problems.rulePattern", args));
      if (rule.pattern.trim().length > 300) list.push(t("sidebar.settings.problems.rulePatternLong", args));
      if (!current.categories.some((category) => category.id === rule.categoryId)) list.push(t("sidebar.settings.problems.ruleCategory", args));
    });
    return list;
  }, [current, t]);

  async function save() {
    if (!draft || settings.status !== "ready") return;
    if (problems.length > 0) {
      toast.error(problems[0]);
      return;
    }
    const known = new Set(draft.value.categories.map((category) => category.id));
    // Manual choices for deleted categories go with them.
    const manual = Object.fromEntries(Object.entries(settings.values.manual).filter(([, id]) => known.has(id)));
    const values = {
      categories: draft.value.categories.map((category) => ({ ...category, name: category.name.trim(), emoji: category.emoji.trim() })),
      rules: draft.value.rules.map((rule) => ({ ...rule, pattern: rule.pattern.trim() })),
      manual,
    };
    const ok = await settings.save(values, draft.base);
    if (ok) {
      resetDraft();
      toast.show(t("sidebar.settings.saved"));
    } else toast.error(t("sidebar.settings.saveFailed"));
  }

  // Live preview of the draft: which rule each project hits.
  const preview = useMemo(() => {
    const classify = createClassifier({ ...current, manual: atlas.library.manual });
    return [...atlas.projects.values()]
      .map((project) => ({ project, result: classify(project.facts) }))
      .sort((a, b) => a.project.name.localeCompare(b.project.name));
  }, [current, atlas.projects, atlas.library.manual]);

  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>{t("sidebar.settings.loading")}</Text>;
  if (settings.status === "error" || settings.status === "invalid")
    return (
      <SettingsSection title={t("sidebar.settings.unreadable")}>
        <SettingsCard>
          <SettingsAction label={settings.error} actionLabel={t("sidebar.settings.reload")} onPress={() => void settings.reload()} />
        </SettingsCard>
      </SettingsSection>
    );

  const categoryOptions = current.categories.map((category) => ({
    value: category.id,
    label: `${category.emoji ? `${category.emoji} ` : ""}${category.name || t("sidebar.settings.categories.unnamedOption")}`,
  }));
  const categoryName = (id: string | null) => {
    const category = current.categories.find((entry) => entry.id === id);
    return category ? `${category.emoji ? `${category.emoji} ` : ""}${category.name}` : t("sidebar.uncategorized");
  };

  const saveBar = dirty ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
      <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>
        {problems.length ? t("sidebar.settings.unsavedProblem", { problem: problems[0] }) : t("sidebar.settings.unsaved")}
      </Text>
      <SmallButton theme={theme} label={t("sidebar.settings.discard")} onPress={resetDraft} />
      <SmallButton theme={theme} label={t("sidebar.settings.save")} onPress={() => void save()} disabled={problems.length > 0 || settings.saving} />
    </View>
  ) : null;

  return (
    <>
      {saveBar}

      <SettingsSection title={t("sidebar.settings.categories.title")} info={t("sidebar.settings.categories.info")}>
        <View style={{ gap: 12 }}>
          {current.categories.map((category, index) => (
            <SettingsCard key={`${category.id}:${epoch}`}>
              <SettingsInput
                label={t("sidebar.settings.categories.name", { index: index + 1 })}
                initialValue={category.name}
                placeholder={t("sidebar.settings.categories.namePlaceholder")}
                onChangeText={(name) => setCategory(category.id, { name })}
              />
              <SettingsInput
                label={t("sidebar.settings.categories.emoji")}
                initialValue={category.emoji}
                placeholder={t("sidebar.settings.categories.emojiPlaceholder")}
                onChangeText={(emoji) => setCategory(category.id, { emoji })}
              />
              <SettingsSelect<CategoryColor>
                label={t("sidebar.settings.categories.color")}
                value={category.color}
                options={categoryColors.map((color) => ({ value: color, label: t(`sidebar.settings.colors.${color}`) }))}
                onValueChange={(color) => setCategory(category.id, { color })}
              />
              <SettingsAction
                label={t("sidebar.settings.categories.delete", { name: category.name || t("sidebar.settings.categories.unnamed") })}
                hint={t("sidebar.settings.categories.deleteHint")}
                actionLabel={t("sidebar.settings.categories.deleteAction")}
                onPress={() =>
                  edit((value) => ({
                    categories: value.categories.filter((entry) => entry.id !== category.id),
                    rules: value.rules.filter((rule) => rule.categoryId !== category.id),
                  }))
                }
              />
            </SettingsCard>
          ))}
          <SettingsCard>
            <SettingsAction
              label={
                current.categories.length === 0
                  ? t("sidebar.settings.categories.none")
                  : t("sidebar.settings.categories.count", { count: current.categories.length })
              }
              actionLabel={t("sidebar.settings.categories.add")}
              onPress={() => edit((value) => ({ ...value, categories: [...value.categories, { id: newId(), name: "", emoji: "", color: "gray" }] }))}
            />
          </SettingsCard>
        </View>
      </SettingsSection>

      <SettingsSection title={t("sidebar.settings.rules.title")} info={t("sidebar.settings.rules.info")}>
        <View style={{ gap: 12 }}>
          {current.rules.map((rule, index) => (
            <SettingsCard key={`${rule.id}:${epoch}`}>
              <SettingsSelect<RuleKind>
                label={t("sidebar.settings.rules.match", { index: index + 1 })}
                value={rule.kind}
                options={ruleKinds.map((kind) => ({ value: kind, label: t(`sidebar.settings.rules.kind.${kind}`) }))}
                onValueChange={(kind) => setRule(rule.id, { kind })}
              />
              <SettingsInput
                label={t("sidebar.settings.rules.pattern")}
                hint={t(`sidebar.settings.rules.hint.${rule.kind}`)}
                initialValue={rule.pattern}
                placeholder={t("sidebar.settings.rules.patternPlaceholder")}
                onChangeText={(pattern) => setRule(rule.id, { pattern })}
              />
              {categoryOptions.length > 0 ? (
                <SettingsSelect<string>
                  label={t("sidebar.settings.rules.category")}
                  value={rule.categoryId}
                  options={categoryOptions}
                  onValueChange={(categoryId) => setRule(rule.id, { categoryId })}
                />
              ) : null}
              <SettingsRow label={t("sidebar.settings.rules.order")}>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <SmallButton theme={theme} label={t("sidebar.settings.rules.up")} disabled={index === 0} onPress={() => moveRule(index, -1)} />
                  <SmallButton
                    theme={theme}
                    label={t("sidebar.settings.rules.down")}
                    disabled={index === current.rules.length - 1}
                    onPress={() => moveRule(index, 1)}
                  />
                  <SmallButton theme={theme} label={t("sidebar.settings.rules.delete")} onPress={() => edit((value) => ({ ...value, rules: value.rules.filter((entry) => entry.id !== rule.id) }))} />
                </View>
              </SettingsRow>
            </SettingsCard>
          ))}
          <SettingsCard>
            <SettingsAction
              label={
                current.categories.length === 0
                  ? t("sidebar.settings.rules.needCategory")
                  : current.rules.length === 0
                    ? t("sidebar.settings.rules.none")
                    : t("sidebar.settings.rules.count", { count: current.rules.length })
              }
              actionLabel={t("sidebar.settings.rules.add")}
              disabled={current.categories.length === 0}
              onPress={() =>
                edit((value) => ({
                  ...value,
                  rules: [...value.rules, { id: newId(), kind: "path", pattern: "", categoryId: value.categories[0]?.id ?? "" }],
                }))
              }
            />
          </SettingsCard>
        </View>
      </SettingsSection>

      <SettingsSection title={t("sidebar.settings.preview.title", { count: preview.length })} info={t("sidebar.settings.preview.info")}>
        <SettingsCard>
          {preview.length === 0 ? <SettingsRow label={t(atlas.loading ? "sidebar.settings.preview.loading" : "sidebar.settings.preview.none")} /> : null}
          {preview.map(({ project, result }) => {
            const index = result.via === "rule" ? current.rules.findIndex((rule) => rule.id === result.ruleId) : -1;
            const via =
              result.via === "manual"
                ? t("sidebar.settings.preview.manual")
                : result.via === "rule"
                  ? t("sidebar.settings.preview.rule", { index: index + 1 })
                  : t("sidebar.settings.preview.noMatch");
            const where = project.facts.remote ?? project.facts.paths[0] ?? "";
            const hosts = project.facts.hosts.map((host) => host.label).join(t("work.separator"));
            return (
              <SettingsRow
                key={project.key}
                label={t("sidebar.settings.preview.row", { project: project.name, category: categoryName(result.categoryId), via })}
                hint={`${where}${hosts ? ` · ${hosts}` : ""}`}
              />
            );
          })}
        </SettingsCard>
      </SettingsSection>

      {saveBar}
    </>
  );
}
