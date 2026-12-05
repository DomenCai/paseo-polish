import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ChildPageRequest, ChildRow } from "../shared/subagent-timeline";

interface ChildReader {
  connect(): Promise<void>;
  close(): Promise<void>;
  getLastServerInfoMessage(): { serverId: string; features?: { projectedSubagentTimeline?: boolean } } | null;
  fetchProviderSubagentTimeline(parent: string, child: string, options: Pick<ChildPageRequest, "direction" | "cursor" | "limit">): Promise<{
    epoch: string; rows: ChildRow[]; hasOlder: boolean; startCursor?: ChildPageRequest["cursor"] | null;
  }>;
  listProviderSubagents(parent: string): Promise<{ subagents: { id: string; status: string }[] }>;
}

// 在插件进程内从宿主加载与 daemon 匹配的 Node 客户端；移动端不需要安装 Node 依赖。
async function localReader(): Promise<ChildReader | null> {
  const hostRequire = createRequire(process.argv[1]);
  let nodeClient: string, control: string;
  try {
    nodeClient = hostRequire.resolve("@getpaseo/client/node");
    control = hostRequire.resolve("@getpaseo/server/daemon-control");
  } catch {
    return null;
  }
  const [{ createHostClient }, { resolvePaseoHome, readDaemonInstance, readLocalCredentialForTarget }] =
    await Promise.all([import(pathToFileURL(nodeClient).href), import(pathToFileURL(control).href)]);
  const home = resolvePaseoHome(process.env);
  const listen = (await readDaemonInstance(home))?.listen;
  if (!listen) throw new Error("The local Paseo daemon is unavailable");
  return createHostClient(listen, {
    clientId: `cid_polish_${randomUUID()}`, clientType: "cli",
    localCredential: () => readLocalCredentialForTarget(home, listen) ?? undefined,
    connectTimeoutMs: 10000, reconnect: { enabled: false },
  });
}

export async function readChildPage(input: ChildPageRequest, serverId: string) {
  const daemon = await localReader();
  if (!daemon) return null;
  try {
    await daemon.connect();
    const info = daemon.getLastServerInfoMessage();
    if (info?.serverId !== serverId || !info.features?.projectedSubagentTimeline) return null;
    const { parentAgentId, subagentId, ...options } = input;
    const [page, descriptors] = await Promise.all([
      daemon.fetchProviderSubagentTimeline(parentAgentId, subagentId, options),
      options.direction === "tail" ? daemon.listProviderSubagents(parentAgentId) : null,
    ]);
    const child = descriptors?.subagents.find(s => s.id === subagentId);
    return {
      epoch: page.epoch, rows: page.rows, hasOlder: page.hasOlder,
      startCursor: page.startCursor ?? (page.rows[0] ? { epoch: page.epoch, seq: page.rows[0].seqStart ?? page.rows[0].seq } : null),
      running: child ? child.status === "running" : null,
    };
  } finally {
    await daemon.close();
  }
}
