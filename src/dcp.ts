/**
 * DCP-inspired suggestions: deduplicate repeated tool calls (same tool +
 * same arguments keep only the latest output) and purge the large inputs of
 * errored tool calls after a configurable number of turns. These produce
 * extra compressible spans merged into the range table shown to the model —
 * the engine never compacts them silently, so nothing is lost without a
 * decision.
 * @module dsh-smart-compact/dcp
 */

import { type Session } from '@deepseek-ai/dsh-session'
import { extractText } from './messages.ts'
import { resolveSurfaceRange } from './region.ts'

export interface DcpSuggestion {
  readonly kind: 'dedup' | 'purge'
  readonly start: number
  readonly end: number
  readonly reason: string
}

interface CallInfo {
  readonly seq: number
  readonly callId: string
  readonly name: string
  readonly args: string
}

/** Tool-call blocks of an assistant message event. */
function toolCallsOf(session: Session, seq: number): CallInfo[] {
  const event = session.snapshotEvents()[seq]
  if (event?.type !== 'assistant/message') return []
  const content = (event.data as { message?: { content?: readonly unknown[] } }).message?.content ?? []
  const out: CallInfo[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: string; id?: string; name?: string; arguments?: unknown }
    if (b.type !== 'tool-call' || typeof b.id !== 'string') continue
    out.push({
      seq,
      callId: b.id,
      name: b.name ?? '',
      args: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? ''),
    })
  }
  return out
}

// Match each result to a single pending call in surface order, including after replay.
function pairs(session: Session): Map<CallInfo, number> {
  const pending = new Map<string, CallInfo>()
  const result = new Map<CallInfo, number>()
  const events = session.snapshotEvents()
  for (const seq of session.surface.nodes) {
    for (const call of toolCallsOf(session, seq)) pending.set(call.callId, call)
    const event = events[seq]
    if (event?.type !== 'tool/result') continue
    const message = event.data.message
    const id = message.toolCallId
    const call = pending.get(id)
    if (call) {
      result.set(call, seq)
      pending.delete(id)
    }
  }
  return result
}

/** Whether a tool/result event carries an error marker. */
function isErrored(session: Session, seq: number): boolean {
  const event = session.snapshotEvents()[seq]
  if (event?.type !== 'tool/result') return false
  const data = event.data as { isError?: boolean; message?: { content?: unknown } }
  // Successful shell output can contain 'error', stderr, or a stack trace.
  return data.isError === true || (data.message as { isError?: boolean })?.isError === true
}

/** Turn number of a surface event (0 when unknown). */
function turnOf(session: Session, seq: number): number {
  return (session.snapshotEvents()[seq]?.data as { turn?: number } | undefined)?.turn ?? 0
}

/** Most recent turn number across the whole log (turn/start events). */
export function latestTurn(session: Session): number {
  let max = 0
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'turn/start') continue
    const turn = (event.data as { turn?: number }).turn ?? 0
    if (turn > max) max = turn
  }
  return max
}

/**
 * Suggest compressing older duplicates of repeated tool calls. For each
 * (tool, args) group the newest call is kept; each older call's
 * [assistant, result] span becomes a dedup suggestion (when it can be
 * balanced).
 */
export function dedupSuggestions(session: Session): DcpSuggestion[] {
  const groups = new Map<string, CallInfo[]>()
  const results = pairs(session)
  for (const call of results.keys()) {
    const key = JSON.stringify([call.name, call.args])
    const list = groups.get(key) ?? []
    list.push(call)
    groups.set(key, list)
  }
  const out: DcpSuggestion[] = []
  for (const calls of groups.values()) {
    if (calls.length < 2) continue
    // Keep the newest; suggest each older one.
    const newest = calls[calls.length - 1]!
    const newestResult = results.get(newest)
    if (newestResult === undefined || isErrored(session, newestResult)) continue
    const newestText = extractText((session.snapshotEvents()[newestResult]?.data as { message?: { content?: unknown } })?.message?.content)
    if (!newestText) continue
    for (const call of calls) {
      if (call === newest) continue
      const resultSeq = results.get(call)
      if (resultSeq === undefined || isErrored(session, resultSeq)) continue
      const oldText = extractText((session.snapshotEvents()[resultSeq]?.data as { message?: { content?: unknown } })?.message?.content)
      if (oldText !== newestText) continue
      try {
        const { start, end } = resolveSurfaceRange(session, call.seq, resultSeq)
        out.push({
          kind: 'dedup',
          start,
          end,
          reason: `duplicate tool call ${call.name} (same arguments and text output) — the latest output is kept verbatim`,
        })
      } catch {
        // Cannot be balanced — skip.
      }
    }
  }
  return out
}

/**
 * Suggest purging the large inputs of errored tool calls older than
 * `turns` turns. The error message stays; only the potentially large input
 * span is reclaimed (kept as a suggestion, never forced).
 */
export function purgeSuggestions(session: Session, turns: number): DcpSuggestion[] {
  if (turns <= 0) return []
  const current = latestTurn(session)
  const out: DcpSuggestion[] = []
  for (const [call, seq] of pairs(session)) {
    if (current - turnOf(session, seq) < turns || !isErrored(session, seq)) continue
    const callSeq = call.seq
    try {
      const { start, end } = resolveSurfaceRange(session, callSeq, seq)
      out.push({
        kind: 'purge',
        start,
        end,
        reason: `errored tool call (${turns}+ turns old) — summarize the error and large input together`,
      })
    } catch {
      // Cannot be balanced — skip.
    }
  }
  return out
}

// Filter both the nudge and the tool report against the same retention policy.
export function allowedSuggestions(session: Session, ranges: readonly {start:number; end:number}[], items: DcpSuggestion[]) {
  const positions = new Map<number,number>(session.surface.nodes.map((seq,i) => [seq,i]))
  return items.filter(item => ranges.some(r =>
    positions.get(r.start)! <= positions.get(item.start)! && positions.get(item.end)! <= positions.get(r.end)!))
}
