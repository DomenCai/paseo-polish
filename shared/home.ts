import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** daemon 所在机器的 home 目录，供客户端把路径缩写成 ~（客户端可能跑在另一台设备上，自己拿不到）。 */
export const homeDirectoryRpc = defineRpc({
  name: "home.directory",
  input: z.object({}),
  output: z.object({ home: z.string() }),
});
