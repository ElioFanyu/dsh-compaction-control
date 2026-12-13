// AI生成
/**
 * Compaction control — Host half.
 *
 * DeepSeek Harness already ships an automatic compaction engine
 * (`@deepseek-ai/dsh-compaction-basic`) that fires when the routed model's
 * context window passes `thresholdRatio` (0.8 by default). That backend is
 * deliberately conservative and has no user-facing knobs, so this plugin
 * gathers four separately-published ideas into one switchable panel:
 *
 *  1. THRESHOLD     replace the live engine's resolved policy, so the trigger
 *                   percentage and the retained-tail percentage become sliders.
 *  2. COMPACT_NOW   register a `compact_now` tool so the model can ask for a
 *                   reduction itself; the run is deferred to idle.
 *  3. IDLE          run a deferred compaction only from a true idle phase, via
 *                   `agent.runMaintenance`, never interrupting a turn.
 *  4. DETERMINISTIC summarize with code instead of a model call: zero tokens,
 *                   and identical input always produces identical output.
 *
 * WHY THE ENGINE'S `config` IS REPLACED RATHER THAN THE PROFILE PATCHED
 * --------------------------------------------------------------------
 * compaction-basic is mounted inside the agent preset's `isolate` group, not as
 * a profile row, so a profile patch cannot reach its `thresholdRatio` without
 * restating the whole preset. The engine also re-reads `this.config` on every
 * decision and `resolveConfig` returns a frozen snapshot, so swapping the
 * reference on the live instance takes effect on the next check with no
 * restart. `ctx.registry` is walked for raw fiber stores because isolation only
 * redirects context *proxies*; a fiber's own store still holds the one engine
 * instance mounted per preset.
 *
 * Verified against DSH 0.3.0-rc.1. Two of its surfaces changed since 0.2.2:
 * the idle claim moved *inside* `compactNow` (which now wraps its own
 * `agent.runMaintenance` and takes an AbortSignal), and the resolved engine
 * policy gained an `auto` flag while `headroomTokens` became non-negative.
 * Both are handled below rather than worked around by the callers.
 *
 * @module @local/dsh-compaction-control
 */

import z from '@deepseek-ai/schemastery'

/** Stable plugin name; must match the row inserted by `cordis.patch.yml`. */
export const name = 'dsh-compaction-control'

/**
 * Every service is reached through `ctx.get()` and is optional: a profile
 * without a Web server still loads, and the tool simply never registers when
 * no tool registry exists.
 */
export const inject = []

/** Route prefix owned by this plugin. */
const ROUTE_PREFIX = '/dsh-compaction-control'

/** compaction-basic's own default trigger. */
const DEFAULT_THRESHOLD_RATIO = 0.8

/** compaction-basic's own default verbatim tail. */
const DEFAULT_RETAIN_RATIO = 0.16

/** Slider floor for the trigger. */
const MIN_THRESHOLD_PERCENT = 17

/** Slider ceiling for the trigger. */
const MAX_THRESHOLD_PERCENT = 90

/** Slider floor for the retained tail. */
const MIN_RETAIN_PERCENT = 1

/** Slider ceiling for the retained tail. */
const MAX_RETAIN_PERCENT = 89

/**
 * `headroomTokens` written onto every engine.
 *
 * The shipped pressure formula is:
 *
 *   messageBudget   = contextWindow - reservedCompletionTokens
 *   thresholdTokens = floor(min(contextWindow * thresholdRatio,
 *                              messageBudget - headroomTokens))
 *
 * The second arm keeps one large request from overflowing the window, but a
 * route declaring a big `maxTokens` (128000 is common here) pins that arm far
 * below the first, which silently caps the slider: on a 1M window with a 128K
 * output reservation and the shipped 65K headroom the arm lands near 74%, so
 * every higher slider position would be inert. A negative headroom cancels the
 * arm outright (`messageBudget - (-1e6)` exceeds any real window), leaving the
 * ratio as the only deciding term.
 *
 * DSH 0.3 rejects a *declared* negative `headroomTokens` (`min(0)` in the
 * schema and an `assertNonNegativeInteger` in `resolveConfig`). It is never
 * declared: `applyPolicy` replaces the engine's already-resolved snapshot, and
 * `resolveCompactSpec` only does arithmetic with this number, so the value
 * survives at runtime while a profile edit could not express it. `maxTokens`
 * is restated separately, because the engine defaults it FROM `headroomTokens`
 * and a negative value would otherwise become the summarizer's own output cap.
 *
 * This is a cancellation, not a budget: the magnitude only has to exceed any
 * real context window.
 */
const HEADROOM_TOKENS = -1e6

/** Output cap used when an engine never declared one. */
const FALLBACK_SUMMARY_MAX_TOKENS = 65536

/**
 * Ratio the engines carry while `autoCompact` is off.
 *
 * The automatic pressure listeners are registered in the engine's constructor
 * and cannot be unregistered afterwards, so "off" is expressed by making the
 * threshold unreachable: the meter's `totalTokens` is a token count, and the
 * threshold is `floor(min(window * ratio, ...))`, so no real session can reach
 * 1.5 windows. Clearing the switch writes the real ratio straight back.
 */
const DISABLED_THRESHOLD_RATIO = 1.5

/** Characters kept per conversational unit by the deterministic summarizer. */
const DETERMINISTIC_PREVIEW_CHARS = 220

/** Most recent compactions remembered for the panel. */
const LOG_LIMIT = 100

/** Request body cap for the small JSON payloads the panel sends. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Live plugin configuration.
 *
 * Every field is `.volatile()`: the Loader commits a volatile-only edit into
 * the running fiber without remounting, so a saved value lands immediately and
 * the `loader/volatile-update` event tells this plugin to re-apply its policy.
 * `@deepseek-ai/dsh-settings` projects exactly these fields as an editable form
 * in the plugin's own row page, which is what makes them adjustable from the UI.
 */
export const Config = z.object({
  thresholdPercent: z.number()
    .min(MIN_THRESHOLD_PERCENT).max(MAX_THRESHOLD_PERCENT).step(1)
    .default(80)
    .description('Trigger automatic compression when the routed context window is this full (percent).')
    .volatile(),
  retainPercent: z.number()
    .min(MIN_RETAIN_PERCENT).max(MAX_RETAIN_PERCENT).step(1)
    .default(16)
    .description('Keep this fraction of the window as verbatim recent turns after a compression (percent).')
    .volatile(),
  autoCompact: z.boolean()
    .default(true)
    .description('Let the built-in automatic pressure compression run.')
    .volatile(),
  modelTool: z.boolean()
    .default(true)
    .description('Register the compact_now tool so the model can request compression itself.')
    .volatile(),
  idleOnly: z.boolean()
    .default(true)
    .description('Run a model-requested compression only once the agent is idle, never mid-turn.')
    .volatile(),
  deterministicSummary: z.boolean()
    .default(false)
    .description('Summarize with deterministic code instead of a model call: zero tokens, reproducible output.')
    .volatile(),
})

/** Read one volatile-or-plain number with a fallback. */
function readNumber(value, fallback) {
  const raw = isVolatileRef(value) ? value.get() : value
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
}

/** Read one volatile-or-plain boolean with a fallback. */
function readBoolean(value, fallback) {
  const raw = isVolatileRef(value) ? value.get() : value
  return typeof raw === 'boolean' ? raw : fallback
}

/** Detect a cosmokit volatile reference across module copies. */
function isVolatileRef(value) {
  return typeof value === 'object' && value !== null
    && typeof value.get === 'function'
}

/** Clamp a finite number into an inclusive range. */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** Resolve the live settings into plain numbers and flags. */
function readSettings(config) {
  const threshold = clamp(
    readNumber(config?.thresholdPercent, DEFAULT_THRESHOLD_RATIO * 100),
    MIN_THRESHOLD_PERCENT,
    MAX_THRESHOLD_PERCENT,
  )
  const retain = clamp(
    readNumber(config?.retainPercent, DEFAULT_RETAIN_RATIO * 100),
    MIN_RETAIN_PERCENT,
    MAX_RETAIN_PERCENT,
  )
  return {
    thresholdRatio: threshold / 100,
    retainRatio: retain / 100,
    thresholdPercent: Math.round(threshold),
    retainPercent: Math.round(retain),
    autoCompact: readBoolean(config?.autoCompact, true),
    modelTool: readBoolean(config?.modelTool, true),
    idleOnly: readBoolean(config?.idleOnly, true),
    deterministicSummary: readBoolean(config?.deterministicSummary, false),
  }
}

/* ---------------------------------------------------------------------- *
 * Live engine discovery
 * ---------------------------------------------------------------------- */

/**
 * Every live compaction engine in the process, one per mounted preset.
 *
 * Read through raw fiber stores, because the profile mounts compaction inside
 * an `isolate` realm where `ctx.get('compaction')` resolves to nothing. A
 * disposed fiber clears its store, which the optional chaining absorbs.
 */
function compactionEngines(ctx) {
  const found = []
  try {
    for (const runtime of ctx.registry.values()) {
      for (const fiber of runtime.fibers ?? []) {
        const impl = fiber.committed?.compaction ?? fiber._store?.compaction
        const engine = impl?.value
        if (engine !== undefined && engine !== null) found.push(engine)
      }
    }
  } catch {
    // A teardown in flight is not a reason to fail the caller.
  }
  return found
}

/** The first live engine, used to run an explicit compaction. */
function firstEngine(ctx) {
  return compactionEngines(ctx)[0]
}

/** Per-engine state this plugin owns: the pre-override output budget. */
const engineBaseline = new WeakMap()

/** Capture (once) the engine's own summary output budget. */
function baselineOf(engine) {
  let baseline = engineBaseline.get(engine)
  if (baseline === undefined) {
    const declared = engine.config?.maxTokens
    baseline = {
      maxTokens: typeof declared === 'number' && declared > 0 ? declared : FALLBACK_SUMMARY_MAX_TOKENS,
    }
    engineBaseline.set(engine, baseline)
  }
  return baseline
}

/**
 * Point every live engine at the current settings.
 *
 * `config` is a frozen snapshot on each instance, so the reference is replaced
 * rather than mutated. An engine whose config is not assigned yet (a service is
 * registered during `super()`, before the subclass constructor finishes) is
 * skipped and picked up by the next apply.
 *
 * @returns how many engines now carry the requested policy.
 */
function applyPolicy(ctx, settings) {
  let applied = 0
  for (const engine of compactionEngines(ctx)) {
    const current = engine.config
    if (current === undefined || current === null) continue

    // The shipped resolver rejects retention that reaches the threshold, and a
    // summary must be smaller than what it replaces, so keep a hair of
    // separation: a slider pair left at 17/17 must not wedge the engine.
    const ceiling = settings.autoCompact ? settings.thresholdRatio : DISABLED_THRESHOLD_RATIO
    const retainRatio = Math.min(settings.retainRatio, Math.max(0.01, Math.min(settings.thresholdRatio, 1) - 0.01))

    const next = {
      ...current,
      thresholdRatio: ceiling,
      retainRatio,
      headroomTokens: HEADROOM_TOKENS,
      // `retainTokens` would win over `retainRatio` in the resolver; drop it so
      // the percentage actually governs.
      retainTokens: undefined,
      maxTokens: baselineOf(engine).maxTokens,
      // DSH 0.3 reads `auto` only in the constructor, where it decides whether
      // the pressure listeners are registered at all. The field is therefore
      // inert here and the unreachable ratio above is what actually switches
      // automatic compression off; restating it keeps the snapshot honest for
      // anything that reports the live policy.
      auto: settings.autoCompact,
    }

    if (current.thresholdRatio !== next.thresholdRatio
      || current.retainRatio !== next.retainRatio
      || current.headroomTokens !== next.headroomTokens
      || current.maxTokens !== next.maxTokens
      || current.auto !== next.auto
      || current.retainTokens !== undefined) {
      engine.config = next
    }
    applied += 1
  }
  return applied
}

/* ---------------------------------------------------------------------- *
 * Deterministic summarizer
 * ---------------------------------------------------------------------- */

/** Marks an engine's summarize function so re-applying cannot double-wrap it. */
const DETERMINISTIC_MARK = Symbol.for('dsh.compaction-control.deterministic')

/** Whether this engine currently summarizes without a model. */
function readDeterministic(engine) {
  return typeof engine?.summarize === 'function' && engine.summarize[DETERMINISTIC_MARK] === true
}

/**
 * Install or remove the deterministic summarizer on every live engine.
 *
 * `summarize` is the engine's one designed customization hook: it returns the
 * safe summary blocks, and everything after it — range selection, the shrink
 * comparison, the durable marker pair — stays official code. A code summarizer
 * therefore keeps all the built-in safety and merely stops making the model
 * call, which is where the tokens go.
 */
function applySummarizer(engines, wantDeterministic, warn) {
  for (const engine of engines) {
    if (wantDeterministic === readDeterministic(engine)) continue
    if (!wantDeterministic) {
      // Drop the instance override so the prototype method is used again.
      try { delete engine.summarize } catch { /* not an own property */ }
      continue
    }
    const fallback = typeof engine.summarize === 'function' ? engine.summarize.bind(engine) : undefined
    const wrapped = async function deterministicSummarize(input, agent, signal) {
      const rendered = renderDeterministic(input)
      if (rendered !== undefined) return rendered
      // Nothing to condense: let the model handle it rather than failing a turn.
      if (fallback === undefined) throw new Error('deterministic summarizer produced no content')
      return fallback(input, agent, signal)
    }
    wrapped[DETERMINISTIC_MARK] = true
    try {
      engine.summarize = wrapped
    } catch (error) {
      warn(`could not install the deterministic summarizer: ${errorText(error)}`)
    }
  }
}

/**
 * Build a summary from the conversation span without any model call.
 *
 * The point is reproducibility: the same span always yields the same text, and
 * hard facts (paths, commands, identifiers, error strings) stay verbatim
 * instead of being re-narrated. Each shadowed message becomes one bounded line
 * tagged with its role, so a reader can still follow what happened.
 */
function renderDeterministic(input) {
  const messages = Array.isArray(input?.messages) ? input.messages : []
  const lines = [
    '## Deterministic checkpoint',
    '',
    'Condensed by code, without a model call: the same conversation span always produces this same text.',
    '',
  ]
  let unit = 0
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role === 'system') continue
    const text = flattenContent(message.content)
    if (text === '') continue
    unit += 1
    const role = typeof message.role === 'string' ? message.role : 'unknown'
    lines.push(`- **${unit}. ${role}**: ${truncate(text, DETERMINISTIC_PREVIEW_CHARS)}`)
  }
  if (unit === 0) return undefined
  const body = lines.join('\n')
  return {
    summary: [{ type: 'text', text: body }],
    provider: 'deterministic',
    model: 'code',
    rawOutput: [{ type: 'text', text: body }],
  }
}

/** Flatten one message's content blocks into plain text. */
function flattenContent(content) {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(`[tool ${String(block.name ?? '')}] ${String(block.arguments ?? '')}`)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** Shorten one line without splitting a surrogate pair. */
function truncate(text, limit) {
  if (text.length <= limit) return text
  let end = limit
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

/** Render an unknown throwable as one line. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/* ---------------------------------------------------------------------- *
 * Host registration
 * ---------------------------------------------------------------------- */

/**
 * Register the policy sync, the optional model tool, the idle handoff, the
 * compaction history, and the panel's HTTP channel.
 *
 * @param ctx - registrant context; every capability is looked up optionally.
 * @param config - the row's live configuration.
 */
export function apply(ctx, config) {
  const log = (message) => { try { ctx.logger?.info?.(`[compaction-control] ${message}`) } catch { /* ignore */ } }
  const warn = (message) => { try { ctx.logger?.warn?.(`[compaction-control] ${message}`) } catch { /* ignore */ } }

  /** Current settings, read fresh so a slider move is visible immediately. */
  const settings = () => readSettings(config)

  /** Compaction records, newest first, for the panel's history. */
  const history = []
  /** Rows opened by `compaction/start`, keyed by compaction id. */
  const pending = new Map()
  /** Requests parked until their agent is idle again. */
  const parked = new WeakMap()

  /* ---- policy sync ---------------------------------------------- */

  /** Push the current policy onto every live engine and summarizer. */
  const sync = () => {
    const current = settings()
    const engines = compactionEngines(ctx)
    applyPolicy(ctx, current)
    applySummarizer(engines, current.deterministicSummary, warn)
    return engines.length
  }

  // The Loader dispatches this to the owning fiber only, after committing the
  // new volatile values — the exact moment a saved slider move lands. The tool
  // half listens on its own so this listener stays free of it.
  ctx.effect(() => ctx.on('loader/volatile-update', () => { sync() }),
    'compaction-control: volatile sync')

  // A preset selected after startup mounts a fresh engine just after its agent
  // appears, so re-apply once that tick settles.
  ctx.effect(() => ctx.on('agent/created', () => { later(() => sync()) }),
    'compaction-control: preset sync')

  // Each step boundary is a cheap re-check for an engine that appeared late.
  //
  // `agent/pre-step` is a waterfall: a listener that returns without calling
  // `next()` vetoes the rest of the chain, so the driver would receive
  // `undefined` instead of a `PreStepDecision` and fail every turn with
  // "Cannot read properties of undefined (reading 'kind')". This observer must
  // stay transparent and hand the decision straight back.
  ctx.effect(() => ctx.on('agent/pre-step', (_payload, next) => { sync(); return next() }),
    'compaction-control: step sync')

  ctx.effect(() => {
    sync()
    const timer = setTimeout(() => { sync() }, 250)
    unref(timer)
    return () => { clearTimeout(timer) }
  }, 'compaction-control: initial sync')

  /* ---- compaction history --------------------------------------- */

  /** Token pressure for one session, when a meter is mounted. */
  const pressureOf = (session) => {
    try {
      const meter = ctx.get('tokenMeter')
      if (meter === undefined || typeof meter.measure !== 'function') return undefined
      const measured = meter.measure(session)
      const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined
      return {
        tokens: typeof measured?.totalTokens === 'number' ? measured.totalTokens : undefined,
        window: typeof context?.contextWindow === 'number' ? context.contextWindow : undefined,
      }
    } catch {
      return undefined
    }
  }

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const id = String(event.data?.compactionId ?? '')
    if (event.type === 'compaction/start') {
      const pressure = pressureOf(session)
      pending.set(id, {
        id: id === '' ? `seq-${event.seq}` : id,
        startedAt: Date.now(),
        before: pressure?.tokens,
        window: pressure?.window,
        standalone: event.data?.turn === null,
      })
      return
    }
    const row = pending.get(id)
    if (row === undefined) return
    if (event.type === 'compaction/summary') {
      row.shadowedTokens = event.data?.shadowedTokenCount
      row.shadowedNodes = Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs.length : undefined
      row.model = event.data?.model
      row.usedModel = event.data?.llmStreamCall === true
      return
    }
    if (event.type === 'compaction/end') {
      row.endedAt = Date.now()
      // `compaction/end` carries `error` only for a failed attempt.
      if (event.data?.error !== undefined && event.data.error !== null) row.error = errorText(event.data.error)
      row.after = pressureOf(session)?.tokens
      history.unshift(row)
      pending.delete(id)
      if (history.length > LOG_LIMIT) history.length = LOG_LIMIT
    }
  }), 'compaction-control: compaction history')

  /* ---- compact_now: the model's own scheduling request ---------- */

  /**
   * Ask for one compaction, honouring the idle-only setting.
   *
   * `compactNow` requires an idle agent: it claims the true idle phase through
   * `runMaintenance`, which is exactly what keeps it from interrupting a turn.
   * With idle-only on and the agent busy, the request is parked and replayed
   * from the `agent/status` transition instead of being forced.
   */
  const requestCompaction = (agent, reason) => {
    const engine = firstEngine(ctx)
    if (engine === undefined || typeof engine.compactNow !== 'function') {
      throw new Error('no compaction engine is mounted, so compression cannot run')
    }
    const busy = agent?.status !== 'idle'
    if (busy && settings().idleOnly) {
      parked.set(agent, { requestedAt: Date.now(), reason })
      return { deferred: true }
    }
    void runNow(agent, engine, reason)
    return { deferred: busy }
  }

  /**
   * Run one explicit compaction, staying off the turn driver either way.
   *
   * DSH 0.3 moved the idle claim into the backend: `compactNow(agent, signal)`
   * itself calls `agent.runMaintenance` and throws `ManualCompactionError` with
   * code `busy` when a turn already owns the agent. Wrapping that call in a
   * second `runMaintenance` — what this plugin did against 0.2.2 — now throws
   * synchronously on every request, so the claim is left entirely to the
   * engine and only the failure classes are handled here.
   */
  const running = new WeakMap()

  const runNow = async (agent, engine, reason) => {
    if (running.has(agent)) return undefined
    const controller = new AbortController()
    running.set(agent, controller)
    try {
      const result = await engine.compactNow(agent, controller.signal)
      log(result === null
        ? `nothing useful to compress (${reason})`
        : `compaction ran (${reason})`)
      return result
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : undefined
      if (code === 'busy') {
        // The agent claimed a turn between the idle probe and the claim: park
        // the request again instead of dropping it, exactly as for a busy agent.
        parked.set(agent, { requestedAt: Date.now(), reason })
        return undefined
      }
      if (code === 'cancelled') {
        log(`compaction cancelled (${reason})`)
        return undefined
      }
      warn(`compaction failed (${reason}): ${errorText(error)}`)
      return undefined
    } finally {
      running.delete(agent)
    }
  }

  /** Replay one parked request once its agent is idle again. */
  const drainParked = async (agent) => {
    const request = parked.get(agent)
    if (request === undefined) return
    if (agent?.status !== 'idle') return
    parked.delete(agent)
    const engine = firstEngine(ctx)
    if (engine === undefined || typeof engine.compactNow !== 'function') return
    await runNow(agent, engine, request.reason)
  }

  ctx.effect(() => ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && parked.has(agent)) void drainParked(agent)
  }), 'compaction-control: idle handoff')

  /* ---- the model-facing tool ------------------------------------ */

  let registered = false
  let unregister

  /** The `compact_now` definition, built once so re-registration is cheap. */
  const toolDefinition = () => ({
    name: 'compact_now',
    description:
      'Condense the earlier part of this conversation into a checkpoint and free context window. '
      + 'Use it when the topic changes, or when the context is nearly full and the earlier turns no '
      + 'longer need to be read in full. It runs between turns, so nothing in flight is interrupted.',
    parameters: {
      reason: {
        type: 'string',
        description: 'Short reason shown to the user beside the compression.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        // `required` belongs on the object (a name array), never on a property:
        // the tool registry rejects the per-property form with a JsonSchemaError.
        required: ['scheduled', 'detail'],
        properties: {
          scheduled: { type: 'boolean' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.detail ?? 'Compression scheduled.') }],
    },
    execute: (args, exec) => {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error('compact_now requires an owning agent session')
      }
      const reason = typeof args?.reason === 'string' && args.reason.trim() !== ''
        ? args.reason.trim()
        : 'model requested'
      const outcome = requestCompaction(agent, reason)
      return {
        scheduled: true,
        detail: outcome.deferred
          ? `Compression scheduled (${reason}); it runs once this turn ends.`
          : `Compression started (${reason}).`,
      }
    },
  })

  /** Withdraw a live registration, if any. */
  const withdrawTool = () => {
    try { unregister?.() } catch { /* already gone */ }
    unregister = undefined
    registered = false
  }

  // `ctx.inject` waits for the service instead of sampling it once. A service
  // that is not mounted yet when this row activates would otherwise be missed
  // for the whole process lifetime.
  ctx.inject(['tools'], (child) => {
    const register = () => {
      if (registered) return
      if (!settings().modelTool) return
      const tools = child.get('tools')
      if (tools === undefined || typeof tools.register !== 'function') return
      unregister = child.effect(() => tools.register(toolDefinition()),
        'compaction-control: compact_now')
      registered = true
    }
    register()
    // The switch is volatile, so turning the tool off must retract it here.
    child.effect(() => child.on('loader/volatile-update', () => {
      if (settings().modelTool) register()
      else withdrawTool()
    }), 'compaction-control: tool switch')
  })

  /* ---- the panel's HTTP channel --------------------------------- */

  /** One JSON round-trip for the panel. */
  const routeHandler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
    const method = req.method ?? 'GET'
    try {
      if (method === 'GET' && (action === '' || action === 'state')) {
        sendJson(res, 200, { ok: true, ...describeState(ctx, settings, history) })
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (!isLoopback(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'loopback only' })
        return
      }
      const body = await readJsonBody(req)
      if (action === 'set') {
        await persist(ctx, body)
        sync()
        sendJson(res, 200, { ok: true, ...describeState(ctx, settings, history) })
        return
      }
      if (action === 'compact') {
        const agents = ctx.get('agents')
        const list = agents !== undefined && typeof agents.list === 'function' ? agents.list() : []
        const wanted = body?.sessionId === undefined ? undefined : String(body.sessionId)
        const agent = (wanted === undefined ? undefined : list.find(row => String(row.id) === wanted)) ?? list[0]
        if (agent === undefined) {
          sendJson(res, 400, { ok: false, error: 'no live agent to compress' })
          return
        }
        const outcome = requestCompaction(agent, 'panel request')
        sendJson(res, 200, { ok: true, scheduled: true, deferred: outcome.deferred })
        return
      }
      sendJson(res, 404, { ok: false, error: `unknown action: ${action}` })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  }

  // Like the tool, the route waits for its service instead of sampling once.
  ctx.inject(['webServer'], (child) => {
    const webServer = child.get('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') return undefined
    return webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: routeHandler })
  })

  log(`loaded (${compactionEngines(ctx).length} engine(s) found)`)
}

/** Current settings plus engine reach and history, for the panel. */
function describeState(ctx, settings, history) {
  const current = settings()
  const engines = compactionEngines(ctx)
  return {
    settings: {
      thresholdPercent: current.thresholdPercent,
      retainPercent: current.retainPercent,
      autoCompact: current.autoCompact,
      modelTool: current.modelTool,
      idleOnly: current.idleOnly,
      deterministicSummary: current.deterministicSummary,
    },
    bounds: {
      threshold: [MIN_THRESHOLD_PERCENT, MAX_THRESHOLD_PERCENT],
      retain: [MIN_RETAIN_PERCENT, MAX_RETAIN_PERCENT],
    },
    engines: engines.length,
    engineRatio: engines.length > 0 && typeof engines[0]?.config?.thresholdRatio === 'number'
      ? engines[0].config.thresholdRatio
      : undefined,
    deterministicActive: engines.some(engine => readDeterministic(engine)),
    budget: budgetOf(ctx, current),
    history: history.slice(0, LOG_LIMIT),
  }
}

/**
 * The concrete token budgets the current settings produce for one live route.
 *
 * The percentages alone do not tell a reader what will actually happen, because
 * the engine derives them from the routed model's window and its output
 * reservation:
 *
 *   messageBudget = contextWindow − reservedCompletionTokens
 *   threshold     = floor(min(contextWindow × thresholdRatio,
 *                            messageBudget + 1e6))       // headroom is negative
 *   retained      = floor(messageBudget × retainRatio)
 *   summarised    = threshold − retained
 *
 * Reporting those numbers is the difference between "40%" and "40% means
 * compress at 512K and keep 102K". Absent a live request context, the fields
 * are simply omitted.
 */
function budgetOf(ctx, current) {
  const context = liveContext(ctx)
  if (context === undefined) return undefined
  const { contextWindow, reservedCompletionTokens } = context
  if (typeof contextWindow !== 'number' || contextWindow <= 0) return undefined
  const reserved = typeof reservedCompletionTokens === 'number' && reservedCompletionTokens >= 0
    ? reservedCompletionTokens
    : 0
  const messageBudget = Math.max(0, contextWindow - reserved)
  // headroomTokens is negative, so the capacity arm is `messageBudget - headroom`
  // and always exceeds the window; the ratio arm is what actually decides.
  const capacityArm = messageBudget - HEADROOM_TOKENS
  const thresholdTokens = Math.floor(Math.min(contextWindow * current.thresholdRatio, capacityArm))
  const retainTokens = Math.floor(messageBudget * current.retainRatio)
  return {
    contextWindow,
    reservedCompletionTokens: reserved,
    messageBudget,
    thresholdTokens,
    retainTokens,
    summarizedTokens: Math.max(0, thresholdTokens - retainTokens),
  }
}

/** The routed request context of any live session, when one exists. */
function liveContext(ctx) {
  try {
    const meter = ctx.get('tokenMeter')
    if (meter === undefined || typeof meter.contextPressure !== 'function') return undefined
    const sessions = ctx.get('sessions')
    const list = sessions !== undefined && typeof sessions.list === 'function' ? sessions.list() : []
    for (const session of list) {
      const pressure = meter.contextPressure(session)
      if (typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0) {
        return {
          contextWindow: pressure.contextWindow,
          reservedCompletionTokens: requestReservation(session),
        }
      }
    }
  } catch {
    // A meter that cannot read any session simply reports no budget.
  }
  return undefined
}

/**
 * Output tokens the routed request reserves, read from the session's own
 * request header.
 *
 * DSH 0.3's `RequestContext` carries only the route and its window; the
 * reservation the engine subtracts comes from the header's `maxTokens`, with
 * the adapter default filling in when the header omits one. That default is
 * only known inside the adapter, so an omitted cap is reported as no
 * reservation. The trigger figure is unaffected (a negative headroom makes the
 * ratio arm decide), while the retained tail is then shown slightly larger
 * than the engine will keep.
 */
function requestReservation(session) {
  try {
    const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const declared = header?.config?.maxTokens
    if (typeof declared === 'number' && declared >= 0) return declared
  } catch {
    // A session without a readable header reserves nothing.
  }
  return 0
}

/** Schedule a callback after the current microtask queue. */
function later(callback) {
  const timer = setTimeout(() => {
    try { callback() } catch { /* a sync failure is already logged by the caller */ }
  }, 0)
  unref(timer)
}

/** Keep a timer from holding the process open. */
function unref(timer) {
  if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref()
}

/* ---------------------------------------------------------------------- *
 * Persistence
 * ---------------------------------------------------------------------- */

/**
 * Persist a settings patch through the config editor, so a panel write lands in
 * the profile patch exactly like a Settings-page edit would. Volatile fields
 * then flow back through the normal `loader/volatile-update` path.
 *
 * The editable entry is this plugin's own row: `ctx.fiber.entry` under the
 * Loader, matched by row name otherwise.
 */
async function persist(ctx, patch) {
  const editor = ctx.get('configEditor')
  if (editor === undefined || typeof editor.edit !== 'function') {
    throw new Error('configuration cannot be saved in this profile')
  }
  const entry = ctx.fiber?.entry
    ?? (typeof editor.entries === 'function'
      ? editor.entries().find(row => row?.options?.name === name)
      : undefined)
  if (entry === undefined) throw new Error('this plugin row is not editable in the current profile')

  await editor.edit(entry, (current) => {
    const next = { ...current }
    const threshold = Number(patch?.thresholdPercent)
    if (Number.isFinite(threshold)) {
      next.thresholdPercent = clamp(Math.round(threshold), MIN_THRESHOLD_PERCENT, MAX_THRESHOLD_PERCENT)
    }
    const retain = Number(patch?.retainPercent)
    if (Number.isFinite(retain)) {
      next.retainPercent = clamp(Math.round(retain), MIN_RETAIN_PERCENT, MAX_RETAIN_PERCENT)
    }
    for (const key of ['autoCompact', 'modelTool', 'idleOnly', 'deterministicSummary']) {
      if (typeof patch?.[key] === 'boolean') next[key] = patch[key]
    }
    return next
  })
}

/* ---------------------------------------------------------------------- *
 * HTTP helpers
 * ---------------------------------------------------------------------- */

/** Read a bounded JSON body from one request. */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(buffer)
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() === '' ? {} : JSON.parse(text)
}

/** Write one JSON response. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/** Whether a socket address is the local machine. */
function isLoopback(address) {
  if (typeof address !== 'string') return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}
