Polish adds appearance presets, collapsible tool groups, and a workspace map to Paseo. You can read the conversation without keeping every tool call open, and expand a group to see the commands and their output.

Open **Settings → Plugins → Polish** to choose a layout and configure tool grouping. For Polish grouping, turn on **Merge tool calls** and set Paseo's **Chat display** to **Full**. Disable timeline replacements from other plugins when using Polish grouping.

- Choose a compact, relaxed, or notes layout. On desktop and web, you can customize reply styling and choose whether long lines in code blocks wrap.
- Expand work groups to inspect tools and reasoning, or keep only the final reply of a completed turn visible. Tool output wraps by default on phones. You can change wrapping in each tool's detail.
- Use the workspace map to find recent work and browse projects by category across connected hosts.

Polish requires Paseo 0.18.1 or newer. It reads workspace details and the visible agent's timeline from your Paseo host to display this information. Subagent details require a host that exposes subagent timelines; the plugin reads them through the local daemon. Settings are stored by Paseo. Polish does not send your conversations to a separate service or require another account.
