// What a run waits on, read from the last answer CI gave. No DOM here, so the rules can be tested on their own.
export type CheckAnswer = { status: 'pass' | 'warn' | 'fail'; at: string };
type RunState = { checked?: CheckAnswer; breaks: { acknowledged?: unknown }[] };

export const openIn = <R extends RunState>(r: R): R['breaks'] => r.breaks.filter((b) => !b.acknowledged);
// CI has answered: a pass, or a warn (Warn mode passes and lists the breaks). Runs stored before trails began have no answer.
export const checkAnswered = (r: RunState): boolean => r.checked?.status === 'pass' || r.checked?.status === 'warn';
// Something on this issue can still change from outside the panel: a break to acknowledge, or a re-run GitHub hasn't answered.
export const waitingOnSomeone = (runs: RunState[]): boolean => runs.some((r) => openIn(r).length > 0 || (r.breaks.length > 0 && !checkAnswered(r)));
// The newest answer across runs, for the banner once nothing is left to do.
export const latestAnswer = (runs: RunState[]): CheckAnswer | undefined => runs.filter(checkAnswered).map((r) => r.checked!).sort((a, z) => a.at.localeCompare(z.at)).at(-1);
