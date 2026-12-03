import { useEffect, useRef, useState } from "react";
import { nextAgentState, type AgentState } from "./agentState";

/** Whether the window is in front, kept up to date. */
function useWindowFocused() {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return focused;
}

/**
 * The state of each DEV tab's agent (S2), from what is observed of it now (`observed`, by tab) and
 * what it was: an agent that stops working while its tab is not looked at (`lookedAt`, the active
 * tab, with the window in front) stays `done` until it is. `onChange` hears every change of state.
 */
export function useAgentStates(
  observed: ReadonlyMap<string, "blocked" | "working" | "idle">,
  lookedAt: string | null,
  onChange?: (tab: string, from: AgentState | undefined, to: AgentState) => void,
): ReadonlyMap<string, AgentState> {
  const focused = useWindowFocused();
  const last = useRef(new Map<string, AgentState>());
  // Worked out while rendering: the next state depends only on the last one and what is seen, and
  // working it out again from the same inputs gives the same state.
  const states = new Map<string, AgentState>();
  for (const [tab, seen] of observed) states.set(tab, nextAgentState(last.current.get(tab), seen, focused && tab === lookedAt));
  last.current = states;

  const reported = useRef(new Map<string, AgentState>());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    for (const [tab, state] of states) {
      const before = reported.current.get(tab);
      if (before !== state) onChangeRef.current?.(tab, before, state);
    }
    reported.current = states;
  });
  return states;
}
