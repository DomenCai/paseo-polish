// Gives each project a category: a manual choice first, then the first rule in order that matches, else none.
import { hostMatcher, pathMatcher, remoteMatcher } from "./match";
import type { Library, Rule } from "./settings";

export interface ProjectFacts {
  key: string;
  // `host/owner/repo`, or null for a project without a remote.
  remote: string | null;
  // Every root path the project has on any machine (repository roots, not worktree folders).
  paths: readonly string[];
  hosts: readonly { id: string; label: string }[];
}

export type Classification =
  | { categoryId: string; via: "manual" }
  | { categoryId: string; via: "rule"; ruleId: string }
  | { categoryId: null; via: null };

const UNCLASSIFIED: Classification = { categoryId: null, via: null };

type Matcher = (facts: ProjectFacts) => boolean;

function matcherFor(rule: Rule): Matcher {
  try {
    if (rule.kind === "remote") {
      const match = remoteMatcher(rule.pattern);
      return (facts) => facts.remote !== null && match(facts.remote);
    }
    if (rule.kind === "path") {
      const match = pathMatcher(rule.pattern);
      return (facts) => facts.paths.some(match);
    }
    const match = hostMatcher(rule.pattern);
    return (facts) => facts.hosts.some(match);
  } catch {
    return () => false;
  }
}

export function createClassifier(library: Pick<Library, "categories" | "rules" | "manual">) {
  const known = new Set(library.categories.map((category) => category.id));
  const rules = library.rules
    .filter((rule) => known.has(rule.categoryId))
    .map((rule) => ({ rule, matches: matcherFor(rule) }));
  return (facts: ProjectFacts): Classification => {
    const manual = library.manual[facts.key];
    if (manual && known.has(manual)) return { categoryId: manual, via: "manual" };
    for (const { rule, matches } of rules) {
      if (matches(facts)) return { categoryId: rule.categoryId, via: "rule", ruleId: rule.id };
    }
    return UNCLASSIFIED;
  };
}
