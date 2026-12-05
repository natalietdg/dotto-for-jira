// Round 12 (persona round 36, 2026-12-04): the panel keeps up with GitHub and with other tabs. Re-run is offered only when
// it can pass, Warn counts as answered, typed reasons survive a redraw, and a second tab gets the current view.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const { checkAnswered, latestAnswer, openIn, waitingOnSomeone } = await import('../static/panel/src/runState.ts');
const main = readFileSync(join(import.meta.dirname, '..', 'static/panel/src/main.ts'), 'utf8');

const acked = { acknowledged: { by: 'Wei Jie', reason: 'x' } };
const open = { acknowledged: null };

describe('round 12 · what a run waits on', () => {
  it('counts a pass and a Warn pass as answered; a fail or no answer is not', () => {
    expect(checkAnswered({ checked: { status: 'pass', at: '1' }, breaks: [] })).toBe(true);
    expect(checkAnswered({ checked: { status: 'warn', at: '1' }, breaks: [] })).toBe(true);
    expect(checkAnswered({ checked: { status: 'fail', at: '1' }, breaks: [] })).toBe(false);
    expect(checkAnswered({ breaks: [] })).toBe(false);
  });
  it('waits while a break is open or an acknowledged run has no answer, and stops once CI answers', () => {
    expect(waitingOnSomeone([{ checked: { status: 'fail', at: '1' }, breaks: [open] }])).toBe(true);
    expect(waitingOnSomeone([{ checked: { status: 'fail', at: '1' }, breaks: [acked] }])).toBe(true);
    expect(waitingOnSomeone([{ checked: { status: 'pass', at: '2' }, breaks: [acked] }])).toBe(false);
    expect(waitingOnSomeone([{ checked: { status: 'warn', at: '2' }, breaks: [acked] }])).toBe(false);
    expect(openIn({ breaks: [open, acked] })).toHaveLength(1);
  });
  it('the banner reads the newest answer, Warn included', () => {
    expect(latestAnswer([{ checked: { status: 'pass', at: '2026-12-04T01:00:00Z' }, breaks: [] }, { checked: { status: 'warn', at: '2026-12-04T02:00:00Z' }, breaks: [] }])?.status).toBe('warn');
  });
  it('offers Re-run only when no break in the run is open, and says "with a warning" for Warn', () => {
    expect(main).toContain("openIn(r).length ? { name: 'Check green', state: 'later', detail: 'after the other breaks in this PR are acknowledged' }");
    expect(main).toContain("' · with a warning'");
    expect(main).toContain("`The PR check passed${last?.status === 'warn' ? ' with a warning' : ''}");
  });
  it('re-reads on return only while something waits, and keeps typed reasons across a redraw', () => {
    expect(main).toContain("document.addEventListener('visibilitychange'");
    expect(main).toContain('!waitingOnSomeone(shownView.runs)');
    expect(main).toContain('input.dataset.break = `${run.runId}:${b.id}`');
    expect(main).toContain('restoreReasons(typed)');
  });
});
