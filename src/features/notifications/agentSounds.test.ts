import { describe, expect, it } from "vitest";
import { playAgentSound, type SoundContext } from "./agentSounds";

/** A Web Audio stand-in that records the notes played. */
function fakeAudio() {
  const notes: { frequency: number; at: number }[] = [];
  const context: SoundContext = {
    currentTime: 10,
    destination: {} as AudioDestinationNode,
    createOscillator: () => {
      const oscillator = {
        type: "sine",
        frequency: { value: 0 },
        connect: (node: unknown) => node,
        start: (at: number) => notes.push({ frequency: oscillator.frequency.value, at }),
        stop: () => {},
      };
      return oscillator as unknown as OscillatorNode;
    },
    createGain: () =>
      ({
        gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: (node: unknown) => node,
      }) as unknown as GainNode,
  };
  return { context, notes };
}

describe("agent sounds (S11)", () => {
  it("plays a different tune for done and for needs an answer", () => {
    const done = fakeAudio();
    const blocked = fakeAudio();
    playAgentSound("done", () => done.context);
    playAgentSound("blocked", () => blocked.context);
    expect(done.notes.length).toBeGreaterThan(0);
    expect(blocked.notes.length).toBeGreaterThan(0);
    expect(done.notes.map((n) => n.frequency)).not.toEqual(blocked.notes.map((n) => n.frequency));
    // Notes follow one another from now on.
    expect(done.notes[0].at).toBeGreaterThanOrEqual(10);
  });

  it("stays silent where sound cannot be played", () => {
    expect(() =>
      playAgentSound("done", () => {
        throw new Error("no audio");
      }),
    ).not.toThrow();
  });
});
