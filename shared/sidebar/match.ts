// Glob matching for category rules. A pattern matches the value itself or anything below it, so `~/Work` covers
// every project inside ~/Work and `github.com/me` covers every repository of that account.
import { normalizeRemote } from "./project-key";

const HOME = "(?:/Users/[^/]+|/home/[^/]+|/root|[a-z]:/users/[^/]+)";

function escape(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globBody(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++;
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else out += escape(char);
  }
  return out;
}

function compile(body: string, caseInsensitive: boolean): RegExp {
  return new RegExp(`^${body}(?:/.*)?$`, caseInsensitive ? "i" : "");
}

// Backslashes become slashes and a drive letter becomes lowercase, so one rule fits macOS, Linux and Windows.
export function normalizePath(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(slashed) ? slashed[0].toLowerCase() + slashed.slice(1) : slashed;
}

export function pathMatcher(pattern: string): (path: string) => boolean {
  let normalized = normalizePath(pattern);
  let prefix = "";
  if (normalized === "~" || normalized.startsWith("~/")) {
    prefix = HOME;
    normalized = normalized.slice(1);
  }
  const regex = compile(prefix + globBody(normalized), false);
  const windows = compile(prefix + globBody(normalized), true);
  return (path) => {
    const value = normalizePath(path);
    // Windows paths compare without case; POSIX paths keep it.
    return /^[a-z]:/.test(value) ? windows.test(value) : regex.test(value);
  };
}

// Accepts a pasted remote URL or a bare `host/owner[/repo]` pattern.
export function remoteMatcher(pattern: string): (remoteKey: string) => boolean {
  const trimmed = pattern.trim();
  const fromUrl = /[@:]/.test(trimmed) && !/[*?]/.test(trimmed) ? normalizeRemote(trimmed) : null;
  const body = (fromUrl ?? trimmed.replace(/^[a-z]+:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "")).toLowerCase();
  const regex = compile(globBody(body), true);
  return (remoteKey) => regex.test(remoteKey);
}

export function hostMatcher(pattern: string): (host: { id: string; label: string }) => boolean {
  const regex = new RegExp(`^${globBody(pattern.trim())}$`, "i");
  return (host) => host.id === pattern.trim() || regex.test(host.label);
}
