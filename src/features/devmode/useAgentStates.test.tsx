// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentStates } from "./useAgentStates";

afterEach(() => vi.restoreAllMocks());

type Observed = ReadonlyMap<string, "blocked" | "working" | "idle">;

describe("useAgentStates (S2)", () => {
  it("remembers an agent that finished out of sight until its tab is looked at, and reports each change", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onChange = vi.fn();
    const { result, rerender } = renderHook(({ observed, lookedAt }: { observed: Observed; lookedAt: string | null }) =>
      useAgentStates(observed, lookedAt, onChange),
    { initialProps: { observed: new Map([["a", "working"]]) as Observed, lookedAt: "b" as string | null } });
    expect(result.current.get("a")).toBe("working");
    rerender({ observed: new Map([["a", "idle" as const]]), lookedAt: "b" });
    expect(result.current.get("a")).toBe("done");
    expect(onChange).toHaveBeenLastCalledWith("a", "working", "done");
    rerender({ observed: new Map([["a", "idle" as const]]), lookedAt: "a" });
    expect(result.current.get("a")).toBe("idle");
    // A tab no longer observed is forgotten.
    rerender({ observed: new Map(), lookedAt: "a" });
    expect(result.current.has("a")).toBe(false);
  });

  it("counts the active tab as not looked at while the window is in the background", () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { result, rerender } = renderHook(({ observed }: { observed: Observed }) => useAgentStates(observed, "a"), {
      initialProps: { observed: new Map([["a", "working"]]) as Observed },
    });
    rerender({ observed: new Map([["a", "idle" as const]]) });
    expect(result.current.get("a")).toBe("done");
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(result.current.get("a")).toBe("idle");
  });
});
