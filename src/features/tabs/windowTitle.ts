const APP_NAME = "PlexusTerm";

/**
 * The window's title bar: the focused tab's title, then its repository next to the app name; the app
 * name alone without either.
 */
export function windowTitle(tabTitle: string | null, repo: string | null = null): string {
  const title = tabTitle?.trim();
  const app = [repo?.trim(), APP_NAME].filter(Boolean).join(" · ");
  return title ? `${title} — ${app}` : app;
}
