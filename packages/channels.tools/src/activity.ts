// Whether this session is working, for the `activity` report: a turn is
// running (pi's agent_start until agent_settled) or a background agent is
// (@tintinweb/pi-subagents' subagents:started, by id, until its
// subagents:completed or subagents:failed). onChange fires only when that
// combined answer changes. With a `beat`, `send` also runs every `every` ms
// while working, so diazo can tell a long turn from a session that went quiet.
export const HEARTBEAT_MS = 5 * 60_000;

export type Activity = {
  stop(): void;
  working(): boolean;
  turnStarted(): void;
  turnSettled(): void;
  backgroundStarted(data: unknown): void;
  backgroundEnded(data: unknown): void;
};

export function createActivity(
  onChange: (working: boolean) => void,
  beat?: { every: number; send: () => void },
): Activity {
  let turn = false;
  const background = new Set<string>();
  const working = (): boolean => turn || background.size > 0;

  let timer: ReturnType<typeof setInterval> | undefined;
  function stop(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  function change(apply: () => void): void {
    const before = working();
    apply();
    const after = working();
    if (after === before) return;
    if (beat) {
      if (after) {
        stop();
        timer = setInterval(beat.send, beat.every);
        timer.unref?.();
      } else stop();
    }
    onChange(after);
  }

  // The subagent events carry { id, type, description }; one without a string
  // id cannot be matched to its end, so it is not counted.
  const idOf = (data: unknown): string | undefined => {
    const id = (data as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : undefined;
  };

  return {
    working,
    stop,
    turnStarted: () => change(() => { turn = true; }),
    turnSettled: () => change(() => { turn = false; }),
    backgroundStarted: (data) => change(() => {
      const id = idOf(data);
      if (id !== undefined) background.add(id);
    }),
    backgroundEnded: (data) => change(() => {
      const id = idOf(data);
      if (id !== undefined) background.delete(id);
    }),
  };
}
