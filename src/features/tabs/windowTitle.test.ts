import { describe, expect, it } from "vitest";
import { windowTitle } from "./windowTitle";

describe("windowTitle", () => {
  it("shows the focused tab's title before the app name", () => {
    expect(windowTitle("✳ Arranque del ordenador")).toBe("✳ Arranque del ordenador — PlexusTerm");
  });

  it("shows only the app name without a tab or with a blank title", () => {
    expect(windowTitle(null)).toBe("PlexusTerm");
    expect(windowTitle("   ")).toBe("PlexusTerm");
  });

  it("puts the tab's repository first, where a long title cannot cut it off", () => {
    expect(windowTitle("✳ Arranque del ordenador", "PlexusTerm")).toBe("PlexusTerm · ✳ Arranque del ordenador — PlexusTerm");
  });

  it("ignores a blank repository, and shows the repository alone when the title is blank", () => {
    expect(windowTitle("bash", " ")).toBe("bash — PlexusTerm");
    expect(windowTitle(null, "daily-work")).toBe("daily-work — PlexusTerm");
  });
});
