import type { PluginI18n } from "@getpaseo/plugin/client";
import { messages } from "../i18n";
import { COMPACT_WIDTH, isPaseoDesktop } from "../platform";

export const REPLY_CODE_BLOCK = ':is([data-testid="assistant-message"], [data-testid="polish-intermediate-reply"]) [data-paseo-markdown-tag="pre"]';
export const REPLY_CODE_TEXT = '[data-paseo-markdown-tag="code"]';
export const REPLY_WRAP_BUTTON = "data-polish-wrap-button";
export const REPLY_WRAP_OVERRIDE = "data-polish-wrap";
export const COMPACT_QUERY = `(width < ${COMPACT_WIDTH}px)`;

// 只在宿主网页挂载现有代码块的按钮，不替换 Markdown 或复制控件。
interface Element {
  readonly isConnected: boolean;
  readonly nodeType: number;
  textContent: string | null;
  closest(selector: string): Element | null;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): Iterable<Element>;
  appendChild(child: Element): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
  remove(): void;
}

interface MediaQuery {
  matches: boolean;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}

type Mutation = { target: Element; addedNodes: Iterable<Element>; removedNodes: { length: number } };

interface WebRuntime {
  document?: { body: Element | null; createElement(tag: string): Element };
  matchMedia?(query: string): MediaQuery;
  MutationObserver?: new (callback: (mutations: Mutation[]) => void) => {
    observe(target: Element, options: { childList: true; subtree: true }): void;
    disconnect(): void;
  };
}

export function watchReplyCodeWrap(i18n: PluginI18n, defaultWrap: boolean) {
  const web = globalThis as unknown as WebRuntime;
  const doc = web.document;
  if (!doc?.body || !web.MutationObserver) return null;

  const media = isPaseoDesktop() ? undefined : web.matchMedia?.(COMPACT_QUERY);
  const controls = new Map<Element, Element>();
  const isWrapped = (block: Element) => {
    const override = block.getAttribute(REPLY_WRAP_OVERRIDE);
    return override ? override === "on" : media?.matches || defaultWrap;
  };
  const updateButton = (block: Element, button: Element) => {
    const wrapped = isWrapped(block);
    const label = i18n.t(messages, wrapped ? "detail.disableWrap" : "detail.enableWrap");
    const text = i18n.t(messages, "detail.wrap");
    if (button.textContent !== text) button.textContent = text;
    button.setAttribute("aria-pressed", String(wrapped));
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
  };
  const refresh = () => {
    for (const [block, button] of controls) updateButton(block, button);
  };

  const attach = (block: Element) => {
    if (
      !block.isConnected ||
      !block.querySelector(`:scope > ${REPLY_CODE_TEXT}`) ||
      block.querySelector(`:scope > [${REPLY_WRAP_BUTTON}]`)
    ) return;

    const button = doc.createElement("button");
    button.setAttribute("type", "button");
    button.setAttribute(REPLY_WRAP_BUTTON, "");
    button.setAttribute("data-paseo-markdown-ignore", "true");
    button.addEventListener("click", () => {
      block.setAttribute(REPLY_WRAP_OVERRIDE, isWrapped(block) ? "off" : "on");
      updateButton(block, button);
    });
    updateButton(block, button);
    controls.set(block, button);
    block.appendChild(button);
  };
  const observer = new web.MutationObserver((mutations) => {
    if (mutations.some((mutation) => mutation.removedNodes.length > 0)) {
      for (const [block, button] of controls) {
        if (!button.isConnected) controls.delete(block);
      }
    }
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1 || node.getAttribute(REPLY_WRAP_BUTTON) !== null) continue;
        // 常见更新是代码块新挂载，或流式输出在已有块里加了代码。
        const block = node.closest(REPLY_CODE_BLOCK);
        if (block) attach(block);
        else for (const descendant of node.querySelectorAll(REPLY_CODE_BLOCK)) attach(descendant);
      }
      // 另一台 host 的插件卸载后，可以接管仍在页面上的代码块。
      if (mutation.removedNodes.length > 0 && mutation.target.nodeType === 1) {
        const block = mutation.target.closest(REPLY_CODE_BLOCK);
        if (block) attach(block);
      }
    }
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  for (const block of doc.body.querySelectorAll(REPLY_CODE_BLOCK)) attach(block);
  media?.addEventListener("change", refresh);

  return {
    setDefault(wrap: boolean) {
      defaultWrap = wrap;
      refresh();
    },
    dispose() {
      observer.disconnect();
      media?.removeEventListener("change", refresh);
      for (const [block, button] of controls) {
        block.removeAttribute(REPLY_WRAP_OVERRIDE);
        button.remove();
      }
      controls.clear();
    },
  };
}
