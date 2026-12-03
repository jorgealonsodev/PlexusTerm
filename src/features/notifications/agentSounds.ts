/**
 * Notification sounds for AI agents (S11): one tune when an agent finishes out of sight, another
 * when it waits for an answer. Made with Web Audio, so no sound files ship with the app.
 */

export type AgentSound = "done" | "blocked";

/** The part of an AudioContext the sounds use. */
export type SoundContext = Pick<AudioContext, "currentTime" | "destination" | "createOscillator" | "createGain">;

/** Each tune's notes (Hz) and how long each lasts (s): rising for done, a repeated high call for an answer. */
const TUNES: Readonly<Record<AgentSound, { notes: readonly number[]; length: number }>> = {
  done: { notes: [660, 880], length: 0.14 },
  blocked: { notes: [988, 740, 988], length: 0.11 },
};

const VOLUME = 0.15;

let shared: AudioContext | null = null;
const defaultContext = (): SoundContext => (shared ??= new AudioContext());

/** Plays a tune; does nothing where sound cannot be played (no audio device, no Web Audio). */
export function playAgentSound(sound: AgentSound, context: () => SoundContext = defaultContext): void {
  try {
    const audio = context();
    const { notes, length } = TUNES[sound];
    notes.forEach((frequency, i) => {
      const at = audio.currentTime + i * length;
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(VOLUME, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, at + length);
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.start(at);
      oscillator.stop(at + length);
    });
  } catch {
    // No sound: the tab still shows the agent's state.
  }
}
