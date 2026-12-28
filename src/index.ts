import { SessionSeq, type EpochHeader } from '@deepseek-ai/dsh-session'
/**
 * dsh-smart-compact — a custom CompactionEngine backend with configurable
 * threshold prompting, a mandatory auto-compaction fallback, DCP-inspired
 * dedup/purge suggestions, a fully configurable summary prompt, and
 * `/compact` that keeps the original engine-driven behavior.
 *
 * Zero external state: no kernel, no ledger files, no in-memory state machine
 * that must stay in sync. Every compression is a standard durable bracket in
 * the append-only session log; block info is rebuilt from the log on demand,
 * and originals are never deleted.
 *
 * Mount it wherever a compaction backend is expected (one per realm):
 *
 * ```yaml
 * - id: compaction-smart
 *   name: 'dsh-smart-compact'
 *   config:
 *     thresholdRatio: 0.5
 *     mandatoryRatio: 0.9
 * ```
 * @module dsh-smart-compact
 */

import {
  CompactionEngine,
  CompactionId,
  ManualCompactionError,
  type ManualCompactionErrorCode,
  type CompactionAgentContext,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'smart-compact-nudge': { kind: 'smart-compact-nudge' }
  }
}
import { resolveConfig, type SmartCompactConfig } from './config.ts'
import { DEFAULT_SUMMARY_PROMPT, buildSummaryPrompt } from './prompt.ts'
import { summarizeRange, type LlmLike } from './summarize.ts'
import {
  abortCompaction,
  beginCompaction,
  buildCompressibleSeqRanges,
  completeCompaction,
  protectedSurfaceSeqs,
  isCheckpointNode,
  rebuildBlockLedger,
  resolveSurfaceRange,
  requireExactSurfaceRange,
  runCompactionTransaction,
  shadowedSeqsOf,
} from './region.ts'
import { countTokens } from './tokens.ts'
import { extractEventText } from './messages.ts'
import { allowedSuggestions, dedupSuggestions, latestTurn, purgeSuggestions } from './dcp.ts'
import { buildNudgeText } from './nudge.ts'
import { makeTools } from './compress-tool.ts'

const DEFAULT_WINDOW = 128000

/** The minimal agent surface the engine reads: session + route options. */
interface SessionAgent {
  session: import('@deepseek-ai/dsh-session').Session
  options: { provider?: string; model?: string }
}

const SYSTEM_PROMPT_SECTION = `## Context management (dsh-smart-compact)
- When context usage reaches the threshold, a short advisory nudge appears. You decide whether to compress with the \`compress\` tool: mode "range" for contiguous spans (surface seqs start..end), mode "message" for single messages. Write ONE dense technical summary per entry — preserve exact paths, commands, error strings, identifiers, decisions, and pending work; discard spent detail.
- At the mandatory level you MUST compress. If you do not, the engine auto-compacts the oldest range for you.
- Compressed content is never deleted: \`dcp_status\` shows usage, compressible ranges, DCP suggestions, and blocks; originals stay recoverable in the session log.`

export class SmartCompactEngine extends CompactionEngine {
  readonly config: SmartCompactConfig
  private readonly engineCtx: Context
  /** Runtime-only cadence guard so the mandatory fallback acts once per turn. */
  private readonly lastAutoCompactTurn = new WeakMap<SessionAgent['session'], number>()
  /** Runtime-only cadence guard so the threshold nudge appears once per turn. */
  private readonly lastNudgeTurn = new WeakMap<SessionAgent['session'], number>()
  private readonly overflowRetried = new WeakSet<SessionAgent['session']>()

  private rangeOpts(): { preserveRecent: number; protectedToolNames: readonly string[]; protectUserMessages: boolean } {
    return {
      preserveRecent: this.config.preserveRecent,
      protectedToolNames: this.config.protectedTools,
      protectUserMessages: this.config.protectUserMessages,
    }
  }

  constructor(ctx: Context, config: Partial<SmartCompactConfig> = {}) {
    super(ctx)
    this.engineCtx = ctx
    this.config = resolveConfig(config)

    const env = {
      config: this.config,
      compressRange: (agent: SessionAgent, start: number, end: number, summary: string) =>
        this.modelCompressRange(agent, start, end, summary),
      windowFor: (agent: SessionAgent) => this.windowFor(agent),
      measureRatio: (agent: SessionAgent) => this.measureRatio(agent),
    }

    if (this.config.autoTools) {
      const registerTools = (): void => {
        const tools = ctx.get('tools')
        if (tools === undefined) return
        for (const tool of makeTools(env)) tools.register(tool)
      }
      registerTools()
      if (ctx.get('tools') === undefined) {
        let done = false
        ctx.on('internal/service', (name: unknown) => {
          if (name === 'tools' && !done) {
            done = true
            registerTools()
          }
        })
      }
    }

    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined && this.config.autoTools) {
      systemPrompt.section({ name: 'dsh-smart-compact', order: 200, text: SYSTEM_PROMPT_SECTION })
    }

    ctx.on('agent/pre-step', async (payload, next) => {
        const old = payload.agent.session.requestHeader()
        const target = payload.modelSelection
        if (old && target && !payload.signal.aborted &&
            (old.config.provider !== target.provider || old.config.model !== target.model)) {
          const config = { ...old.config, ...target }
          if (old.adapterDefaults?.maxTokens) delete config.maxTokens
          if (target.reasoningEffort === undefined) delete config.reasoningEffort
          await this.checkSwitch(payload.agent, { ...old, config, adapterDefaults: undefined }, payload.signal)
        } else if (!payload.signal.aborted) {
          try {
            await this.compactIfNeeded(payload.agent, 'pressure', payload.signal)
          } catch {
            // Pressure recovery is best-effort; keep the original step available.
          }
        }
        const decision = await next()
        if (!this.config.autoTools || !this.config.autoNudge || payload.signal.aborted || decision.kind === 'reject') return decision
        let ratio = 0
        try {
          ratio = await this.measureRatio(payload.agent)
        } catch {
          ratio = 0
        }
        if (ratio <= 0 || ratio < this.config.thresholdRatio) return decision
        const session = payload.agent.session
        // Nudge once per turn: repeated pre-steps of a multi-step turn must
        // not re-inject the advisory message.
        const turn = latestTurn(session)
        if (this.lastNudgeTurn.get(session) === turn) return decision
        this.lastNudgeTurn.set(session, turn)
        const ranges = buildCompressibleSeqRanges(session, this.rangeOpts())
        const suggestions = allowedSuggestions(session, ranges, [
          ...(this.config.dedupEnabled ? dedupSuggestions(session) : []),
          ...purgeSuggestions(session, this.config.purgeErroredTurns),
        ])
        const message = createUserMessage({
          content: [{
            type: 'text',
            text: buildNudgeText({
              ratio,
              thresholdRatio: this.config.thresholdRatio,
              mandatoryRatio: this.config.mandatoryRatio,
              ranges,
              suggestions,
            }),
          }],
          source: { kind: 'smart-compact-nudge' },
        })
        return { ...decision, messages: [...decision.messages, message] }
    })

    // Wrap routing so that the final proposed model is priced before it is committed.
    ctx.on('agent/request', async ({ agent, signal }, next) => {
      const config = await next()
      const previous = agent.session.requestHeader()
      if (signal.aborted || previous === undefined || !config.provider || !config.model
          || (previous.config.provider === config.provider && previous.config.model === config.model)) return config
      await this.checkSwitch(agent, { ...previous, config }, signal)
      return config
    }, { prepend: true })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetried.delete(agent.session)
    })
    ctx.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
      const session = agent.session
      const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflow = (reason.kind === 'error' || reason.kind === 'aborted') &&
        reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
      if (reason.kind === 'stop' || reason.kind === 'tool-calls') this.overflowRetried.delete(session)
      if ((!overflow && !cut) || signal.aborted || this.overflowRetried.has(session)) return next()
      if (!buildCompressibleSeqRanges(session, this.rangeOpts()).length) return next()
      this.overflowRetried.add(session)
      const recover = async () => {
        const generation = session.surface.replaceGeneration
        try {
          await this.compactIfNeeded(agent, 'context-overflow', signal)
          return !signal.aborted && session.surface.replaceGeneration > generation
        } catch { return false }
      }
      // A capped response must be discarded by the driver before replacing history.
      if (cut) return { kind: 'retry', beforeResend: async () => { await recover() } }
      if (await recover()) return { kind: 'retry' }
      return next()
    })
  }

  /** Reject an unsafe route before the driver admits the pending step. */
  private async checkSwitch(agent: SessionAgent, header: EpochHeader, signal: AbortSignal): Promise<void> {
      const { config } = header
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          signal.throwIfAborted()
          if (await this.measureRatio(agent, header, true, signal) < this.config.mandatoryRatio) return
          if (await this.autoCompactOldest(agent, signal) === null) break
        }
        signal.throwIfAborted()
        if (await this.measureRatio(agent, header, true, signal) < this.config.mandatoryRatio) return
        throw new Error('no safe reduction below the target model pressure threshold')
      } catch (error) {
        signal.throwIfAborted()
        throw new LlmError(
          `Cannot switch to ${config.provider}/${config.model}: ${this.errorMessage(error)}`,
          'MODEL_SWITCH_COMPACTION_FAILED', { cause: error },
        )
      }
  }

  async windowFor(agent: SessionAgent): Promise<number> {
    if (this.config.modelContextLimit !== undefined) return this.config.modelContextLimit
    const route = agent.session.requestHeader()?.config ?? agent.options
    try {
      const info = await this.engineCtx.get('llm')?.resolveModelInfo?.(route.provider ?? '', route.model ?? '')
      return info?.context?.contextWindow ?? DEFAULT_WINDOW
    } catch {
      return DEFAULT_WINDOW
    }
  }

  /** Price the actual or proposed durable request envelope, including completion reservation. */
  async measureRatio(
    agent: SessionAgent,
    header = agent.session.requestHeader(),
    strict = false,
    signal?: AbortSignal,
  ): Promise<number> {
    const meter = this.engineCtx.get('tokenMeter')
    if (meter === undefined) {
      if (strict) throw new Error('token meter unavailable')
      return 0
    }
    const route = header?.config ?? agent.options
    const info = await this.engineCtx.get('llm')?.resolveModelInfo?.(route.provider ?? '', route.model ?? '', signal)
    const capacity = this.config.modelContextLimit ?? info?.context?.contextWindow
    if (strict && capacity === undefined) throw new Error('target model context window unknown')
    const window = capacity ?? DEFAULT_WINDOW
    const reserved = header?.config.maxTokens ?? info?.defaultMaxTokens ?? 0
    const budget = window - reserved - this.config.headroomTokens
    if (strict && budget <= 0) throw new Error('target model output reservation leaves no input capacity')
    const measurement = meter.measure(agent.session, header)
    return measurement.totalTokens / Math.max(1, budget)
  }

  /** Prefer the last route that actually answered: a newly selected target may be too small. */
  private summaryRoute(agent: SessionAgent): { provider: string; model: string } {
    const events = agent.session.snapshotEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type !== 'assistant/message') continue
      const { provider, model } = event.data.message.source
      if (provider && model) return { provider, model }
    }
    const route = agent.session.requestHeader()?.config ?? agent.options
    return { provider: route.provider ?? '', model: route.model ?? '' }
  }

  private llmOf(): LlmLike {
    const llm = this.engineCtx.get('llm')
    if (llm === undefined) throw new Error('dsh-smart-compact: llm service unavailable')
    return llm as unknown as LlmLike
  }

  /** Engine-written summary of one span using the configurable prompt. */
  private async engineSummarizeRange(agent: SessionAgent, start: number, end: number, route: { provider: string; model: string }, signal?: AbortSignal): Promise<string> {
    const info = await this.engineCtx.get('llm')?.resolveModelInfo?.(route.provider, route.model, signal)
    return summarizeRange(this.llmOf(), agent.session, start, end, {
      prompt: this.config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT,
      contextWindow: info?.context?.contextWindow,
      maxTokens: Math.min(this.config.summarizationMaxTokens, info?.defaultMaxTokens ?? Infinity),
      ...route,
      signal,
    })
  }

  /**
   * A1: direct paths must never shadow a compaction checkpoint, the latest
   * real user message, or (when `protectUserMessages` is set) ANY user
   * message. Position checks use surface indices so post-replace
   * non-monotonic seqs stay correct.
   */
  private enforceProtection(session: import('@deepseek-ai/dsh-session').Session, start: number, end: number): void {
    const protectedSeqs = protectedSurfaceSeqs(session, this.rangeOpts())
    for (const seq of shadowedSeqsOf(session, start, end)) {
      if (protectedSeqs.has(seq)) {
        const event = session.snapshotEvents()[seq]
        const reason = event && isCheckpointNode(event) ? 'checkpoint' : event?.type === 'user/message' ? 'latest user message or protected user message' : 'retained or protected tool content'
        throw new Error(`dsh-smart-compact: span includes protected seq ${seq} (${reason}); consult dcp_status`)
      }
    }
  }

  private manualError(code: ManualCompactionErrorCode, message: string, cause?: unknown): ManualCompactionError {
    return cause === undefined ? new ManualCompactionError(code, message) : new ManualCompactionError(code, message, { cause })
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * Durable LLM-backed compression of one balanced span inside one bracket
   * transaction: `compaction/start` is appended BEFORE any model work (the
   * durable lock), every failure aborts the bracket with the error recorded
   * and originals intact, and success completes it with the raw LLM output
   * preserved. Used by `/compact` (compactNow), compactRegion and the
   * automatic path.
   */
  private async summarizeAndLand(
    agent: SessionAgent,
    start: number,
    end: number,
    signal?: AbortSignal,
    opts: { sourceCommandId?: CommandId; manual?: boolean } = {},
  ): Promise<CompactionResult> {
    const session = agent.session
    const effectiveSignal = signal ?? new AbortController().signal
    let s: number
    let e: number
    try {
      ({ start: s, end: e } = requireExactSurfaceRange(session, start, end))
    } catch (error) {
      if (opts.manual) throw this.manualError('changed', this.errorMessage(error), error)
      throw error
    }
    this.enforceProtection(session, s, e)
    const shadowed = shadowedSeqsOf(session, s, e)
    let tokens = 0
    for (const seq of shadowed) {
      const event = session.snapshotEvents()[seq]
      if (event !== undefined) tokens += countTokens(extractEventText(event))
    }
    const { provider, model } = this.summaryRoute(agent)
    const sourceCommandId = opts.sourceCommandId
    let bracket: ReturnType<typeof beginCompaction>
    try {
      bracket = beginCompaction(session, sourceCommandId)
    } catch (error) {
      if (opts.manual) throw this.manualError('busy', this.errorMessage(error), error)
      throw error
    }
    let summaryText: string
    try {
      summaryText = await this.engineSummarizeRange(agent, s, e, { provider, model }, effectiveSignal)
    } catch (error) {
      const message = this.errorMessage(error)
      abortCompaction(session, bracket, message)
      if (!opts.manual) throw error
      if (effectiveSignal.aborted) throw this.manualError('cancelled', 'compaction cancelled', error)
      throw this.manualError('summary', `summarization failed: ${message}`, error)
    }
    // Changed-span guard: the selected span must still be on the surface.
    if (effectiveSignal.aborted) {
      abortCompaction(session, bracket, 'compaction cancelled')
      if (opts.manual) throw this.manualError('cancelled', 'compaction cancelled')
      effectiveSignal.throwIfAborted()
    }
    let unchanged = false
    try {
      requireExactSurfaceRange(session, s, e)
      this.enforceProtection(session, s, e)
      unchanged = shadowedSeqsOf(session, s, e).join(',') === shadowed.join(',')
    } catch {
      // A changed pairing or newly protected node invalidates the old selection.
    }
    if (!unchanged) {
      abortCompaction(session, bracket, 'span changed during summarization')
      if (!opts.manual) throw new Error('dsh-smart-compact: span changed during summarization')
      throw this.manualError('changed', 'span changed during summarization')
    }
    if (countTokens(summaryText) >= tokens) {
      abortCompaction(session, bracket, 'summary does not reduce estimated tokens')
      if (opts.manual) throw this.manualError('summary', 'summary does not reduce estimated tokens')
      throw new Error('dsh-smart-compact: summary does not reduce estimated tokens')
    }
    const summary: ContentBlock[] = [{ type: 'text', text: summaryText }]
    let landed: { compactionId: CompactionId; seqs: SessionSeq[] }
    try {
      landed = completeCompaction(session, bracket, {
        start: s,
        end: e,
        shadowedSeqs: shadowed,
        summary,
        shadowedTokenCount: tokens,
        provider,
        model,
        sourceCommandId,
        llmStreamCall: true,
        rawOutput: summary,
      })
    } catch (error) {
      // completeCompaction is fully synchronous and its compaction/end is
      // always its last append: ANY throw here means no end exists yet, so
      // appending one abort-end is always safe (never a double-end) and
      // closes the durable lock on the commit-failure path.
      const message = `commit failed: ${this.errorMessage(error)}`
      abortCompaction(session, bracket, message)
      if (!opts.manual) throw error
      throw this.manualError('commit', message, error)
    }
    const { compactionId, seqs } = landed
    return {
      compactionId: CompactionId(compactionId),
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      startSeq: seqs[0]!,
      summarySeq: seqs[1]!,
      endSeq: seqs[3]!,
      summary,
      shadowedRange: { start: SessionSeq(s), end: SessionSeq(e) },
      shadowedSeqs: [...shadowed],
      shadowedTokenCount: tokens,
    }
  }

  /** Durable replace of one balanced span with an ALREADY-written summary (the compress-tool path). */
  private landWrittenRange(agent: SessionAgent, start: number, end: number, summaryText: string, sourceCommandId?: CommandId): CompactionResult {
    const session = agent.session
    const { start: s, end: e } = requireExactSurfaceRange(session, start, end)
    this.enforceProtection(session, s, e)
    const shadowed = shadowedSeqsOf(session, s, e)
    let tokens = 0
    for (const seq of shadowed) {
      const event = session.snapshotEvents()[seq]
      if (event !== undefined) tokens += countTokens(extractEventText(event))
    }
    if (!summaryText.trim() || countTokens(summaryText) >= tokens) throw new Error('dsh-smart-compact: summary must reduce estimated tokens')
    const summary: ContentBlock[] = [{ type: 'text', text: summaryText }]
    const { compactionId, seqs } = runCompactionTransaction(session, {
      start: s,
      end: e,
      shadowedSeqs: shadowed,
      summary,
      shadowedTokenCount: tokens,
      provider: agent.options.provider ?? '',
      model: agent.options.model ?? '',
      sourceCommandId,
    })
    return {
      compactionId: CompactionId(compactionId),
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      startSeq: seqs[0]!,
      summarySeq: seqs[1]!,
      endSeq: seqs[3]!,
      summary,
      shadowedRange: { start: SessionSeq(s), end: SessionSeq(e) },
      shadowedSeqs: [...shadowed],
      shadowedTokenCount: tokens,
    }
  }

  /** The `compress` tool path: model-written summary lands a durable replace. */
  async modelCompressRange(agent: SessionAgent, start: number, end: number, summary: string): Promise<string> {
    if (!summary.trim()) throw new Error("empty summary")
    const result = this.landWrittenRange(agent, start, end, summary.trim())
    return `  compressed seqs ${result.shadowedRange.start}..${result.shadowedRange.end} (~${result.shadowedTokenCount - countTokens(summary.trim())} net tokens saved)`
  }

  // Limit the input before opening the transaction. Never split a tool exchange.
  private async oldestSpan(agent: SessionAgent, signal: AbortSignal) {
    const session = agent.session
    const ranges = buildCompressibleSeqRanges(session, this.rangeOpts())
    if (!ranges.length) return
    const route = this.summaryRoute(agent)
    const info = await this.engineCtx.get('llm')?.resolveModelInfo?.(route.provider, route.model, signal)
    signal.throwIfAborted()
    const limit = info?.context?.contextWindow ?? this.config.modelContextLimit ?? DEFAULT_WINDOW
    const budget = Math.floor(limit * 0.75) - countTokens(this.config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT) - 128
    const events = session.snapshotEvents()
    for (const range of ranges) {
      const nodes = shadowedSeqsOf(session, range.start, range.end)
      let remaining = budget
      let end: number | undefined
      for (const seq of nodes) {
        remaining -= countTokens(extractEventText(events[seq]!)) + 24
        if (remaining < 0) break
        end = seq
      }
      if (end === undefined) continue
      const span = resolveSurfaceRange(session, range.start, end)
      if (span.start === range.start && span.end === end) return span
      if (span.start === range.start && nodes.indexOf(SessionSeq(span.end)) < nodes.indexOf(SessionSeq(end))) return span
    }
  }

  /** Auto-compact the oldest fitting span with an engine-written summary. */
  private async autoCompactOldest(agent: SessionAgent, signal: AbortSignal): Promise<CompactionResult | null> {
    const range = await this.oldestSpan(agent, signal)
    if (!range) return null
    try {
      return await this.summarizeAndLand(agent, range.start, range.end, signal)
    } catch {
      // Automatic path is best-effort: the bracket was aborted with the
      // failure recorded and originals intact — do not fail the turn.
      return null
    }
  }

  /**
   * Automatic path: `context-overflow` always auto-compacts (the hard safety
   * net); `pressure` auto-compacts only at/above the mandatory line, once per
   * turn, after the model had a chance to act.
   */
  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    if (trigger === 'context-overflow') return this.autoCompactOldest(agent, signal)
    let ratio = 0
    try {
      ratio = await this.measureRatio(agent)
    } catch {
      ratio = 0
    }
    if (ratio < this.config.mandatoryRatio) return null
    const turn = latestTurn(agent.session)
    if (this.lastAutoCompactTurn.get(agent.session) === turn) return null
    const result = await this.autoCompactOldest(agent, signal)
    if (result !== null) this.lastAutoCompactTurn.set(agent.session, turn)
    return result
  }

  /** `/compact`: engine-driven LLM summary of the oldest fitting span (original behavior). */
  override async compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    let maintenanceSignal: AbortSignal | undefined
    try {
      return await agent.runMaintenance(async (maintSignal) => {
        maintenanceSignal = maintSignal
        signal.throwIfAborted()
        maintenanceSignal.throwIfAborted()
        const range = await this.oldestSpan(agent, maintenanceSignal)
        if (!range) return null
        // L1: summarization and the durable bracket follow the agent-owned
        // maintenance signal, not the outer request signal.
        return this.summarizeAndLand(agent, range.start, range.end, maintenanceSignal, {
          sourceCommandId,
          manual: true,
        })
      })
    } catch (error) {
      if (error instanceof ManualCompactionError) throw error
      if (signal.aborted || maintenanceSignal?.aborted === true) {
        throw this.manualError('cancelled', 'compaction cancelled', error)
      }
      // runMaintenance throws synchronously when the agent is already active.
      throw this.manualError('busy', this.errorMessage(error), error)
    }
  }

  /** Force-compact an explicit surface span with an engine-written summary. */
  override async compactRegion(
    start: number,
    end: number,
    agent: CompactionAgentContext,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    signal?.throwIfAborted()
    return this.summarizeAndLand(agent, start, end, signal)
  }
}

export {
  resolveConfig,
  type SmartCompactConfig,
  DEFAULT_SUMMARY_PROMPT,
  buildSummaryPrompt,
  buildCompressibleSeqRanges,
  rebuildBlockLedger,
  resolveSurfaceRange,
  runCompactionTransaction,
  shadowedSeqsOf,
  dedupSuggestions,
  purgeSuggestions,
  buildNudgeText,
  makeTools,
}
export default SmartCompactEngine
