import { db, now, type RunRecord } from '../db.js';
import { failureText, sseEvents } from '../lib/sse.js';
import { errorText } from '../lib/errors.js';
import { engineFor, gatewayIfRunning, holdGateway, runSlot, type Engine } from '../engine.js';
import type { Conversation } from '../store.js';
import { askApproval, runEnded, runMoved, type Settled } from './approvals.js';
import { eventName, runEvent, runState, startedRun, stoppedStatus, type ApprovalRequest, type RunState, type StepEvent } from './run-events.js';

/**
 * A Hermes run: one turn of a bot's agent on its gateway (POST /v1/runs), whoever asked for it. A chat
 * turn (agent/turns.ts), a voice reply (voice-relay.ts) and a call's summary (voice.ts) each make a
 * HermesRun, and this file starts it, follows its events and stops it, so the three agree on what a
 * run did:
 *
 *   gateway ──start──► started ──follow──► completed   run.completed, with its final answer
 *      │                  │          ├───► failed      run.failed, or run.cancelled / run.interrupted
 *      │                  │          │                 that the caller didn't ask for (Hermes stopped it)
 *      │                  │          ├───► lost        the stream ended with no end event: Hermes'
 *      │                  │          │                 record of the run decides, completed or failed
 *      │                  │          └───► left        the caller stopped following
 *      │                  └──stop──► stopped (Hermes was asked; it ends the run on its side)
 *      └──the caller gave up before Hermes had the run: nothing to stop
 *
 * The caller's own Stop aborts `follow`'s signal, which throws. `close` is the end, however it came:
 * the gateway's warm-up slot is released, prompts still waiting expire (agent/approvals.ts), a run
 * that hasn't ended is stopped, since nobody follows it any more, and the gateway is let go. From
 * `gateway` to `close` the run holds its gateway (engine.ts holdGateway), so new provider settings
 * don't restart it under the run.
 *
 * A run is in `runs` from when Hermes has it until it is seen to end or Hermes answers its stop. The
 * gateways outlive this server, so a restart (every deploy and update) finds there the runs nobody
 * follows any more and settles them before any new run starts (settleLeftoverRuns). A run whose stop
 * couldn't be asked, because its gateway was down, is settled the same way before the bot's next run.
 *
 * A gateway killed or restarted under a run (its slice's memory limit, or needrestart after a bot ran
 * apt) leaves that run `unknown` in Hermes, and Hermes holds every later run of the same session
 * behind it until someone says it won't finish. Settling resolves it (POST /v1/runs/<id>/resolve-unknown),
 * so the chat's next message runs instead of failing with `unknown_execution`.
 */

export interface RunRequest {
  /** The bot's model choice; null runs Hermes' default. */
  model: string | null;
  provider: string | null;
  input: string;
  instructions: string;
  /** Hermes' session: the conversation the run continues. */
  session: string;
  effort: string;
}

export type RunEnd =
  /** `recovered`: the stream broke before the end and the answer came from Hermes' record, so what streamed may stop short of it. */
  | { how: 'completed'; output: string; recovered?: boolean }
  | { how: 'failed'; error: string }
  | { how: 'left' };

/** Why a run whose stream ended with no end event failed. */
const LOST = 'the agent stopped answering before it finished; its gateway may have restarted or run out of memory';

/** Statuses of a run that is over (GET /v1/runs/<id>). */
const OVER = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** Who asked for the run. */
export type Surface = RunRecord['surface'];

const headers = (e: Engine, json: boolean) => ({
  ...(json ? { 'content-type': 'application/json' } : { accept: 'text/event-stream' }),
  ...(e.key ? { authorization: `Bearer ${e.key}` } : {}),
});

const remember = db.prepare<[string, string, number, string]>('INSERT OR REPLACE INTO runs(id,bot_id,surface,started_at) SELECT ?, id, ?, ? FROM bots WHERE id=?');
const forget = db.prepare<[string]>('DELETE FROM runs WHERE id=?');

/** What GET /v1/runs/<id> says of a run, or null when the gateway doesn't answer or doesn't know it. */
async function stateOf(engine: Engine, id: string) {
  const res = await fetch(`${engine.url}/v1/runs/${id}`, { headers: headers(engine, true), signal: AbortSignal.timeout(5_000) }).catch(() => null);
  return res?.ok ? runState(await res.json().catch(() => null)) : null;
}

/** Asks Hermes to stop a run. The status it answered, or null when it didn't answer or refused. */
async function requestStop(engine: Engine, id: string, what: string): Promise<string | null> {
  const res = await fetch(`${engine.url}/v1/runs/${id}/stop`, { method: 'POST', headers: headers(engine, true), body: '{}', signal: AbortSignal.timeout(10_000) })
    .catch((e: unknown) => {
      console.warn(`[hermes] couldn't stop ${what} ${id}; it may still be running: ${errorText(e)}`);
      return null;
    });
  if (!res) return null;
  if (!res.ok) {
    console.warn(`[hermes] Hermes refused to stop ${what} ${id} (HTTP ${res.status}); it may still be running`);
    return null;
  }
  return stoppedStatus(await res.json().catch(() => null));
}

/**
 * Tells Hermes a run its gateway lost won't finish, so the runs queued behind it in its session go on.
 * True when Hermes took it.
 */
async function resolveLost(engine: Engine, id: string, state: RunState, what: string): Promise<boolean> {
  if (!state.admission) {
    console.warn(`[hermes] couldn't resolve ${what} ${id}, which its gateway lost: Hermes didn't name its admission`);
    return false;
  }
  const res = await fetch(`${engine.url}/v1/runs/${id}/resolve-unknown`, {
    method: 'POST', headers: headers(engine, true), body: JSON.stringify(state.admission), signal: AbortSignal.timeout(10_000),
  }).catch((e: unknown) => errorText(e));
  if (typeof res === 'string' || !res.ok) {
    console.warn(`[hermes] couldn't resolve ${what} ${id}, which its gateway lost: ${typeof res === 'string' ? res : await failureText(res)}`);
    return false;
  }
  console.log(`[hermes] resolved ${what} ${id}, which its gateway lost, so its session's next run can start`);
  return true;
}

/**
 * Settles a run in `runs` that nobody follows: one Hermes still has going is stopped, one its gateway
 * lost is resolved, one it finished hands back its answer. It stays in `runs` only when Hermes says
 * it is still there but wouldn't stop or resolve it, for the next settling to try again.
 */
async function settle(r: RunRecord, what: string): Promise<string | null> {
  let answer: string | null = null;
  let keep = false;
  const engine = gatewayIfRunning(r.bot_id);
  const state = engine ? await stateOf(engine, r.id) : null;
  if (engine && state?.status === 'completed') answer = state.output.trim();
  else if (engine && state?.status === 'unknown') keep = !(await resolveLost(engine, r.id, state, what));
  else if (engine && !(state && OVER.has(state.status))) {
    // Going, or the gateway didn't say (it may only be slow): asked to stop either way.
    const stopped = await requestStop(engine, r.id, what);
    if (stopped !== null) console.log(`[hermes] ${r.bot_id}: stopped ${what} ${r.id}, which nobody follows`);
    else if (state) keep = true;
  }
  if (!keep) forget.run(r.id);
  return answer;
}

/** Settles once the runs the last process left are settled; new runs wait for it. */
let leftovers: Promise<unknown> = Promise.resolve();

/** A run the last process left, settled: `answer` is its final answer if Hermes finished it meanwhile. */
export interface Leftover { botId: string; surface: Surface; answer: string | null }

/**
 * On server start: the runs the last process started and never saw end. Their events went to a
 * process that is gone, so nobody follows them; each is settled (settle). By run id.
 */
export function settleLeftoverRuns(): Promise<Map<string, Leftover>> {
  const left = db.prepare<[], RunRecord>('SELECT * FROM runs').all();
  const settled = (async () => {
    const out = new Map<string, Leftover>();
    await Promise.all(left.map(async (r) => {
      const answer = await settle(r, `the ${r.surface} run the last process left`);
      out.set(r.id, { botId: r.bot_id, surface: r.surface, answer });
    }));
    return out;
  })();
  leftovers = settled.catch(() => {});
  return settled;
}

/** Runs this process follows, or is still asking Hermes to stop: the rest of a bot's `runs` are nobody's. */
const followed = new Set<string>();
const botRuns = db.prepare<[string], RunRecord>('SELECT * FROM runs WHERE bot_id=?');
/** A bot's settling of runs nobody follows, while it lasts, so two runs starting at once share it. */
const settling = new Map<string, Promise<void>>();

/**
 * Before a bot's run starts: its runs this process stopped following without Hermes answering their
 * stop (the gateway was down, as when it restarted under them). Their sessions may be held behind
 * one Hermes lost, which the new run would queue behind and fail with `unknown_execution`.
 */
function settleOrphans(botId: string): Promise<void> {
  const running = settling.get(botId);
  if (running) return running;
  const orphans = botRuns.all(botId).filter((r) => !followed.has(r.id));
  if (!orphans.length) return Promise.resolve();
  const done = Promise.all(orphans.map((r) => settle(r, `${botId}'s ${r.surface} run`)))
    .then(() => {}, (e: unknown) => console.warn(`[hermes] ${botId}: couldn't settle its earlier runs: ${errorText(e)}`))
    .finally(() => settling.delete(botId));
  settling.set(botId, done);
  return done;
}

export class HermesRun {
  private engine: Engine | null = null;
  private runId: string | null = null;
  /** Settles once the request that creates the run has been answered. */
  private creating: Promise<void> | null = null;
  private slot: ((event?: unknown) => void) | null = null;
  /** Lets go of the gateway (engine.ts holdGateway). */
  private release: (() => void) | null = null;
  /** Hermes said the run ended: there is nothing left to stop. */
  private ended = false;
  private stopping: Promise<string> | null = null;
  private closed = false;

  constructor(readonly botId: string, readonly surface: Surface) {}

  /** Hermes' id for the run, once it has one. */
  get id(): string | null {
    return this.runId;
  }

  /** The bot's gateway, started if it isn't running. */
  async gateway(): Promise<Engine> {
    if (this.engine) return this.engine;
    if (!this.closed) this.release ??= holdGateway(this.botId);
    this.engine = await engineFor(this.botId, { held: !!this.release });
    return this.engine;
  }

  /**
   * Starts the run. Right after its gateway starts, a bot's first run goes alone for a moment
   * (runSlot). False when `signal` was aborted before Hermes had the run; throws when Hermes refuses it.
   */
  async start(req: RunRequest, signal: AbortSignal): Promise<boolean> {
    const engine = await this.gateway();
    if (signal.aborted) return false;
    // Not beside a run the last process left, or one this process lost, on the same session.
    await leftovers;
    await settleOrphans(this.botId);
    if (signal.aborted) return false;
    this.slot = await runSlot(this.botId);
    if (signal.aborted) return false;
    let answered!: () => void;
    this.creating = new Promise<void>((res) => { answered = res; });
    try {
      // Not aborted with the caller: a run Hermes started that nobody knows the id of could not be stopped.
      const res = await fetch(`${engine.url}/v1/runs`, {
        method: 'POST',
        headers: headers(engine, true),
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          model: req.model || 'hermes-agent',
          ...(req.provider ? { provider: req.provider } : {}),
          input: req.input,
          instructions: req.instructions,
          session_id: req.session,
          model_options: { reasoning_effort: req.effort },
        }),
      });
      if (!res.ok) throw new Error(await failureText(res));
      const id = startedRun(await res.json());
      if (!id) throw new Error('Hermes started no run');
      this.runId = id;
      followed.add(id);
      remember.run(id, this.surface, now(), this.botId);
      return true;
    } finally {
      answered();
    }
  }

  /**
   * Follows the run's events until it ends, handing every event but its end to `onEvent`, which
   * returns true to stop following. Throws when `signal` is aborted (the caller's Stop) or the
   * stream can't be opened.
   */
  async follow(signal: AbortSignal, onEvent: (ev: StepEvent) => boolean | void): Promise<RunEnd> {
    const engine = this.engine;
    const id = this.runId;
    if (!engine || !id) throw new Error('the run never started');
    const res = await fetch(`${engine.url}/v1/runs/${id}/events`, { headers: headers(engine, false), signal });
    if (!res.ok || !res.body) throw new Error(await failureText(res));
    // Set while the caller's handler runs: what it throws is the caller's, not a broken stream.
    let handling = false;
    try {
      for await (const raw of sseEvents(res.body)) {
        const ev = runEvent(raw.data);
        if (!ev) continue;
        this.slot?.(eventName(ev));
        // A prompt may have ended without an answer (Hermes' own timeout) once the run moves on.
        if (ev.event !== 'approval.request' && ev.event !== 'approval.responded') runMoved(id);
        switch (ev.event) {
          case 'run.completed':
            this.over();
            return { how: 'completed', output: typeof ev.output === 'string' ? ev.output.trim() : '' };
          case 'run.failed': {
            const error = typeof ev.error === 'string' && ev.error ? ev.error : 'the agent run failed';
            // Hermes fails a run its session holds behind a lost one (`unknown_execution`) but keeps it
            // queued, to run once that one is resolved with nobody following it: close() stops it.
            const state = await stateOf(engine, id);
            if (!state || OVER.has(state.status)) this.over();
            return { how: 'failed', error };
          }
          case 'run.cancelled':
          case 'run.interrupted':
            // Not a Stop from here (that aborts `signal`): Hermes, or something else, stopped the run.
            this.over();
            return { how: 'failed', error: typeof ev.error === 'string' && ev.error ? ev.error : 'the run was stopped' };
          default:
            handling = true;
            if (onEvent(ev)) return { how: 'left' };
            handling = false;
        }
      }
    } catch (e) {
      if (signal.aborted || handling) throw e;
      // A gateway that dies mid-stream usually cuts the connection rather than closing it.
      console.warn(`[hermes] ${this.botId}: the events of the ${this.surface} run ${id} broke off: ${errorText(e)}`);
    }
    if (signal.aborted) throw new Error('aborted');
    return this.lost(engine, id);
  }

  /**
   * The run's events ended with no end event. A gateway killed by its slice's memory limit (units.ts)
   * leaves exactly this, and so does one that restarted; rarely, only the stream broke. Hermes' record
   * of the run decides: an answer it finished is the answer, anything else is a failure. A run Hermes
   * still has going is stopped when the caller closes it, since nobody can follow it now.
   */
  private async lost(engine: Engine, id: string): Promise<RunEnd> {
    const state = await stateOf(engine, id);
    if (state?.status === 'completed') {
      this.over();
      return { how: 'completed', output: state.output.trim(), recovered: true };
    }
    // Over: nothing is left to stop. When Hermes didn't say (gone, or only slow to answer), close()
    // still asks it to stop, and a run it can't be asked about stays in `runs` for the next start.
    if (state && OVER.has(state.status)) this.over();
    console.warn(`[hermes] ${this.botId}: the ${this.surface} run ${id} sent no end; Hermes says ${state ? state.status : 'nothing of it'}`);
    return { how: 'failed', error: LOST };
  }

  /** Hermes asks before an action: the card shows in `convo` (agent/approvals.ts). The approval's id, or null when it can't be asked. */
  askApproval(event: ApprovalRequest, o: { convo: Conversation; tool: { name: string; label: string } | null; onSettled?: (outcome: Settled) => void }): string | null {
    if (!this.engine || !this.runId) return null;
    return askApproval({ convo: o.convo, engine: this.engine, runId: this.runId, event, tool: o.tool, onSettled: o.onSettled });
  }

  /** Hands the running turn more input; Hermes gives it to the agent before its next model call. */
  async steer(input: string): Promise<{ ok: boolean; why: string }> {
    if (!this.engine || !this.runId) return { ok: false, why: 'the run never started' };
    const res = await fetch(`${this.engine.url}/v1/runs/${this.runId}/steer`, { method: 'POST', headers: headers(this.engine, true), body: JSON.stringify({ input }) })
      .catch((e: unknown) => errorText(e));
    if (typeof res === 'string') return { ok: false, why: res };
    return { ok: res.ok, why: `HTTP ${res.status}` };
  }

  /**
   * Asks Hermes to stop the run, once; if the request creating it is still out, once it is answered.
   * Resolves with the status Hermes answered ('cancelled' when there was nothing left to stop), or ''
   * when there was no run or no answer. Never rejects.
   */
  stop(): Promise<string> {
    this.stopping ??= (async () => {
      await this.creating;
      const engine = this.engine;
      const id = this.runId;
      if (!engine || !id) return '';
      const status = await requestStop(engine, id, `${this.botId}'s ${this.surface} run`);
      // Hermes has it; one it couldn't be asked about stays in `runs` for the next start to settle.
      if (status !== null) forget.run(id);
      return status ?? '';
    })();
    return this.stopping;
  }

  /** Hermes says the run is over: nothing is left to stop or settle. */
  private over() {
    this.ended = true;
    if (this.runId) forget.run(this.runId);
  }

  /** Done with the run, however it went. A run that hasn't ended is stopped: nobody follows it any more. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.slot?.();
    const id = this.runId;
    if (id) {
      // Its prompts can't be answered once nobody follows the run.
      runEnded(id);
      // Followed until Hermes answers its stop; one it didn't answer is settled before the bot's next run.
      if (!this.ended) void this.stop().then(() => followed.delete(id));
      else followed.delete(id);
    }
    this.release?.();
  }
}
