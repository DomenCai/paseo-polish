import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useTerminals, useTranslation, type PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useCallback, useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { projectDeleteTerminalWorkspace } from "../../shared/sidebar/project-actions";
import type { Item, ProjectTarget } from "../../shared/sidebar/tree";
import { messages } from "../i18n";
import type { SidebarColors } from "../look/colors";

type OpenTerminal = PluginSidebarViewProps["navigation"]["openTerminal"];

// SDK 会在读取目标主机的终端列表时抛出订阅错误，只隔离这一小块等待界面。
class TerminalBoundary extends Component<{ onFailure: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? null : this.props.children; }
}

function WaitForTerminal({ hostId, id, openTerminal, onClose, onFailure }: {
  hostId: string; id: string; openTerminal: OpenTerminal; onClose: () => void; onFailure: () => void;
}) {
  const [terminal] = useTerminals({ hosts: [hostId], where: ({ ref }) => ref.id === id });
  useEffect(() => {
    if (!terminal) {
      const timeout = setTimeout(onFailure, 10_000);
      return () => clearTimeout(timeout);
    }
    onClose();
    openTerminal(terminal);
  }, [terminal, onClose, openTerminal, onFailure]);
  return null;
}

export function ProjectDeleteDialog({ target, items, theme, colors, openTerminal, onClose }: {
  target: ProjectTarget & { projectName: string; hostLabel: string };
  items: readonly Item[];
  theme: PluginTheme;
  colors: SidebarColors;
  openTerminal: OpenTerminal;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [starting, setStarting] = useState(false);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const workspaceId = projectDeleteTerminalWorkspace(items, target);
  const onFailure = useCallback(() => {
    onClose();
    toast.error(t("sidebar.deleteProject.terminalNotFound", { host: target.hostLabel }));
  }, [onClose, toast, t, target.hostLabel]);

  const open = async () => {
    if (starting || !workspaceId) return;
    setStarting(true);
    try {
      const created = await getPaseoClient(target.hostId).terminals.create({ workspaceId });
      setTerminalId(created.id);
    } catch (error) {
      toast.error(t("sidebar.menu.failure", {
        action: t("sidebar.deleteProject.terminalFailed"),
        error: error instanceof Error ? error.message : String(error),
      }));
      setStarting(false);
    }
  };

  return (
    <Modal
      open
      title={t("sidebar.deleteProject.title")}
      onOpenChange={(shown) => { if (!shown) onClose(); }}
    >
      <Modal.Content>
        {terminalId ? (
          <TerminalBoundary onFailure={onFailure}>
            <WaitForTerminal hostId={target.hostId} id={terminalId} openTerminal={openTerminal} onClose={onClose} onFailure={onFailure} />
          </TerminalBoundary>
        ) : null}
        <Text style={{ color: colors.title, fontSize: 14, lineHeight: 21 }}>
          {t("sidebar.deleteProject.copied", { project: target.projectName, host: target.hostLabel })}
        </Text>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
          <Pressable
            accessibilityRole="button"
            onPress={onClose}
            style={({ pressed }) => ({
              paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6, justifyContent: "center",
              backgroundColor: pressed ? colors.hoverFill : theme.colors.surface2,
            })}
          >
            <Text style={{ color: theme.colors.foreground }}>{t("sidebar.deleteProject.cancel")}</Text>
          </Pressable>
          {workspaceId ? <Pressable
            accessibilityRole="button"
            disabled={starting}
            onPress={() => void open()}
            style={({ pressed }) => ({
              paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6, justifyContent: "center",
              opacity: starting || pressed ? 0.7 : 1, backgroundColor: theme.colors.accent,
            })}
          >
            <Text style={{ color: theme.colors.accentForeground }}>
              {t(starting ? "sidebar.deleteProject.openingTerminal" : "sidebar.deleteProject.openTerminal")}
            </Text>
          </Pressable> : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}
