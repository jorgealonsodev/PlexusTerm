const APP_NAME = "PlexusTerm";

/**
 * The window's title bar: the focused tab's repository and title, then the app name. The repository
 * goes first, so a long title cut off at the end still shows it; the app name alone without either.
 */
export function windowTitle(tabTitle: string | null, repo: string | null = null): string {
  const shown = [repo?.trim(), tabTitle?.trim()].filter(Boolean).join(" · ");
  return shown ? `${shown} — ${APP_NAME}` : APP_NAME;
}
