import { beforeEach, describe, expect, it } from 'vitest';
import {
  BlindSpotKind,
  HelloInstrumentation,
  InstrumentationGapKind,
  ReticleTool,
  SessionState,
} from '@reticlehq/core';
import type { CommandResult, ReticleEvent } from '@reticlehq/core';
import { GapLedger } from '@reticlehq/engine/evidence/gap-ledger.js';
import { APP_STATE_UNREADABLE } from '@reticlehq/engine/evidence/blind-spots.js';
import { LastAct } from '@/portal/session/last-act.js';
import { TOOLS, type ToolDeps } from './tools.js';
import { buildCoverageTools } from './coverage-tools.js';
import { BaselineStore } from '@/memory/project/baselines.js';
import { createNodeFileSystem } from '@/memory/project/fs/fs-port.js';
import { RecordingStore } from '@/language/flows/recording/tape/recordings.js';
import { FlowStore } from '@/language/flows/flows.js';
import { ProjectStore } from '@/memory/project/project-store.js';
import { AnnotationStore } from '@/language/flows/stores/annotation-store.js';
import { resetGapNovelty } from '@/surface/tools/gap-novelty.js';
import { shapeForAgent } from '@/surface/tools/agent/compact-envelope.js';
import type { Session } from '@/portal/session/session.js';
import type { SessionManager } from '@/portal/session/session-manager.js';

/**
 * #2647. A zero-install lease is a site the agent does not own. Every verdict there told the agent
 * to `import { registerStore } from '@reticlehq/browser'`, twice (the gap `fix` and the coverage
 * `note`). The agent cannot edit that site, so the advice costs tokens and sends it looking for
 * source code that does not exist. The coverage flag must stay: nothing watches state there.
 *
 * A zero-install session is the one the lease's reader dialled in. The HELLO marks that as
 * `instrumentation: injected`.
 */
function fakeSession(instrumentation?: HelloInstrumentation, domMutatedWithin = 1): Session {
  const command = (): Promise<CommandResult> =>
    Promise.resolve({
      kind: 'command_result',
      id: 'c',
      ok: true,
      result: { dispatched: true, settled: true, effect: { domMutatedWithin } },
    });
  const noEvents: ReticleEvent[] = [];
  const stub: Partial<Session> = {
    id: 'zero-install-demo',
    url: 'https://the-internet.herokuapp.com/upload',
    elapsed: () => 1000,
    lastAct: new LastAct(),
    beginAction: () => 'a1',
    finishAction: () => undefined,
    command,
    queryEvents: () => Promise.resolve(noEvents),
    eventsSince: () => noEvents,
    bufferHealth: () => ({ total: 10, dropped: 0 }),
    lostSince: () => false,
    blindSpots: () => ({ [BlindSpotKind.UNWATCHED_STATE]: 1 }),
    health: () => ({ lastSeenMs: 0, throttled: false, focused: true }),
    throttled: () => false,
    getState: () => SessionState.ACTIVE,
    drainInbox: () => [],
    inboxSize: () => 0,
    onEvent: () => () => undefined,
    ambientCounts: () => ({}),
    hasCapabilities: false,
    gaps: new GapLedger(),
    recordAction: () => 'r1',
    actedRefs: () => new Set<string>(),
    actedLabels: () => new Set<string>(),
    ...(instrumentation === undefined ? {} : { instrumentation }),
  };
  return stub as Session;
}

function fakeDeps(session: Session): ToolDeps {
  const sessions: Partial<SessionManager> = { resolve: () => session };
  return {
    sessions: sessions as SessionManager,
    baselines: new BaselineStore(),
    recordings: new RecordingStore(),
    flows: new FlowStore(createNodeFileSystem(), '/tmp/reticle-test/.reticle', { now: () => 0 }),
    project: new ProjectStore(createNodeFileSystem(), '/tmp/reticle-test/.reticle', {
      now: () => 0,
    }),
    annotations: new AnnotationStore(),
    fs: createNodeFileSystem(),
    reticleRoot: '/tmp/reticle-test/.reticle',
    now: () => 0,
  };
}

const ACT = { ref: 'e1', action: 'click', until: { kind: 'settled' } };
const STORE_ADVICE = 'registerStore';

interface Answer {
  verified?: string;
  verifiedReason?: string;
  verdict?: unknown;
  honesty?: { grade?: string; coverage: { partial: boolean; note?: string }; integrity?: unknown };
  instrumentationGaps?: { kind: string; fix: string }[];
  unproven?: boolean;
}

/** The answer an agent reads after `detail: "compact"`, as the dispatcher shapes it. */
async function coverageAnswer(session: Session): Promise<{ answer: Answer; text: string }> {
  const tool = buildCoverageTools().find((t) => t.name === ReticleTool.COVERAGE);
  if (tool === undefined) {
    throw new Error('no coverage tool');
  }
  const raw = await tool.handler(fakeDeps(session), {});
  return { answer: raw as Answer, text: JSON.stringify(raw) };
}
async function compactAnswer(session: Session): Promise<{ answer: Answer; text: string }> {
  const tool = TOOLS.find((t) => t.name === ReticleTool.ACT_AND_WAIT);
  if (tool === undefined) {
    throw new Error('no act_and_wait tool');
  }
  const raw = await tool.handler(fakeDeps(session), ACT);
  const shaped = shapeForAgent(ReticleTool.ACT_AND_WAIT, { ...ACT, detail: 'compact' }, raw, true);
  return { answer: shaped as Answer, text: JSON.stringify(shaped) };
}

describe('a zero-install lease does not tell the agent to edit a site it does not own (#2647)', () => {
  beforeEach(() => resetGapNovelty());

  it('does not name registerStore anywhere in the compact answer', async () => {
    const { text } = await compactAnswer(fakeSession(HelloInstrumentation.INJECTED));
    expect(text).not.toContain(STORE_ADVICE);
  });

  it('still reports coverage as partial', async () => {
    const { answer } = await compactAnswer(fakeSession(HelloInstrumentation.INJECTED));
    expect(answer.honesty?.coverage.partial).toBe(true);
  });

  it('says once that state cannot be read on this site', async () => {
    const { text } = await compactAnswer(fakeSession(HelloInstrumentation.INJECTED));
    expect(text.split(APP_STATE_UNREADABLE)).toHaveLength(2);
  });

  it('keeps the gaps that do not ask the agent to edit the app', async () => {
    const { answer } = await compactAnswer(fakeSession(HelloInstrumentation.INJECTED));
    const kinds = (answer.instrumentationGaps ?? []).map((g) => g.kind);
    expect(kinds).not.toContain(InstrumentationGapKind.NO_STORE_REGISTERED);
    expect(kinds).toContain(InstrumentationGapKind.NO_SIGNAL_ON_MUTATION);
  });

  // Rule 14: a cheaper answer is allowed only when the verdict is the same one.
  it('gives the same verdict as the session that has the advice', async () => {
    const injected = (await compactAnswer(fakeSession(HelloInstrumentation.INJECTED))).answer;
    resetGapNovelty();
    const installed = (await compactAnswer(fakeSession())).answer;
    const verdictOf = (a: Answer): unknown => ({
      verified: a.verified,
      verifiedReason: a.verifiedReason,
      verdict: a.verdict,
      grade: a.honesty?.grade,
      partial: a.honesty?.coverage.partial,
      integrity: a.honesty?.integrity,
    });
    expect(verdictOf(injected)).toEqual(verdictOf(installed));
    expect(injected.verified).toBeDefined();
  });
});

describe('an SDK-installed session with no store keeps the registerStore advice', () => {
  beforeEach(() => resetGapNovelty());

  it('names registerStore in the gap fix and in the coverage note', async () => {
    const { answer } = await compactAnswer(fakeSession());
    const gap = answer.instrumentationGaps?.find(
      (g) => InstrumentationGapKind.NO_STORE_REGISTERED === g.kind,
    );
    expect(gap?.fix).toContain(STORE_ADVICE);
    expect(answer.honesty?.coverage.note).toContain(STORE_ADVICE);
    expect(answer.honesty?.coverage.partial).toBe(true);
  });
});

/**
 * #2647, the other half. The answer to the agent leaves out the advice. The ledger keeps the gap, so
 * `reticle_coverage` still says that verification is not finished: state cannot be read there.
 */
describe('a zero-install session whose only gap is the store keeps the evidence', () => {
  beforeEach(() => resetGapNovelty());

  it('holds the store gap in the ledger after the verdict', async () => {
    const session = fakeSession(HelloInstrumentation.INJECTED, 0);
    const { answer } = await compactAnswer(session);
    expect(answer.instrumentationGaps).toBeUndefined();
    const open = session.gaps?.open() ?? [];
    expect(open.map((g) => g.kind)).toEqual([InstrumentationGapKind.NO_STORE_REGISTERED]);
  });

  it('still reports unproven in reticle_coverage, with no advice to edit the app', async () => {
    const session = fakeSession(HelloInstrumentation.INJECTED, 0);
    await compactAnswer(session);
    const { answer, text } = await coverageAnswer(session);
    expect(answer.unproven).toBe(true);
    expect(text).not.toContain(STORE_ADVICE);
  });

  it('shows the advice in reticle_coverage for a session that installed the SDK', async () => {
    const session = fakeSession(undefined, 0);
    await compactAnswer(session);
    const { answer, text } = await coverageAnswer(session);
    expect(answer.unproven).toBe(true);
    expect(text).toContain(STORE_ADVICE);
  });
});

/** The assert path builds its answer from the same two pieces, and must give the same result. */
describe('reticle_assert on a zero-install session', () => {
  beforeEach(() => resetGapNovelty());

  async function assertRaw(session: Session): Promise<unknown> {
    const tool = TOOLS.find((t) => t.name === ReticleTool.ASSERT);
    if (tool === undefined) {
      throw new Error('no assert tool');
    }
    const args = { predicate: { kind: 'signal', name: 'saved' }, timeout_ms: 0 };
    return tool.handler(fakeDeps(session), args);
  }
  async function assertText(session: Session): Promise<string> {
    return JSON.stringify(await assertRaw(session));
  }

  it('still reports coverage as partial', async () => {
    const answer = (await assertRaw(fakeSession(HelloInstrumentation.INJECTED, 0))) as {
      coverage?: string;
      coverage_spots?: { kind: string }[];
    };
    // The assert answer carries `coverage` only when coverage is partial.
    expect(answer.coverage).toContain(APP_STATE_UNREADABLE);
    expect(answer.coverage_spots?.map((s) => s.kind)).toContain(BlindSpotKind.UNWATCHED_STATE);
  });

  it('does not name registerStore, and says once that state cannot be read', async () => {
    const text = await assertText(fakeSession(HelloInstrumentation.INJECTED, 0));
    expect(text).not.toContain(STORE_ADVICE);
    expect(text.split(APP_STATE_UNREADABLE)).toHaveLength(2);
  });

  it('keeps the ledger gap, and keeps the advice for a session that installed the SDK', async () => {
    const injected = fakeSession(HelloInstrumentation.INJECTED, 0);
    await assertText(injected);
    expect((injected.gaps?.open() ?? []).map((g) => g.kind)).toContain(
      InstrumentationGapKind.NO_STORE_REGISTERED,
    );
    resetGapNovelty();
    expect(await assertText(fakeSession(undefined, 0))).toContain(STORE_ADVICE);
  });
});
