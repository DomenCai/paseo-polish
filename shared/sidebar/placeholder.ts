// remote-hand runs an agent on one machine (brain) against files on another (hand). The brain keeps an empty
// placeholder workspace for it; the hand has the real one. The placeholder would show the project twice.
export const REMOTE_HAND_SESSION_KEY = "remote-hand.session";
const INTERNAL_PROJECT_PATH = /\/plugin-data\/remote-hand\/(?:workspaces|mirrors)(?:\/|$)/;

export function isRemoteHandPlaceholderPath(directory: string): boolean {
  return INTERNAL_PROJECT_PATH.test(directory.replace(/\\/g, "/"));
}
