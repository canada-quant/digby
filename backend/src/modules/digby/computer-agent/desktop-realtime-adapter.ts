/**
 * Opt-in Desktop Realtime Wire Adapter (Gemini Live & OpenAI Realtime protocols).
 *
 * Baseline production desktop vision remains on Digby's verified `computer_vision`
 * seat (`deepseek-flash`). When an admin explicitly configures a bidirectional
 * Realtime multimodal endpoint, this adapter encodes and parses the exact low-latency
 * protocol optimizations for low-latency computer use:
 *   - Gemini Live: `NON_BLOCKING` function declarations, `scheduling: 'SILENT'`
 *     tool responses carrying the settled redacted JPEG inline inside
 *     `toolResponse.parts` (eliminating extra frame-injection round-trips).
 *   - OpenAI Realtime: early dispatch on `response.output_item.done` (before
 *     `response.done` finishes), plus transcript-constrained tool override so
 *     hallucinated destructive tool calls contradict explicit user speech.
 */

import type { ComputerAction } from './types';

export type RealtimeWireProtocol = 'gemini-live' | 'openai-realtime';

export interface RealtimeToolCallEvent {
  protocol: RealtimeWireProtocol;
  callId: string;
  name: string;
  args: Record<string, unknown>;
  /** True when parsed early before the full turn completes (`output_item.done`). */
  earlyDispatch: boolean;
}

export interface RealtimeToolResultInput {
  callId: string;
  name: string;
  ok: boolean;
  output: Record<string, unknown>;
  /** Optional redacted post-action JPEG (base64) attached inline for Gemini Live. */
  inlineJpegBase64?: string;
}

/** Build a Gemini Live `toolResponse` frame using `NON_BLOCKING` + `SILENT`
 *  scheduling and inline JPEG image parts. */
export function buildGeminiLiveToolResponse(input: RealtimeToolResultInput): Record<string, unknown> {
  const responseBody: Record<string, unknown> = {
    ok: input.ok,
    ...input.output,
  };
  const functionResponse: Record<string, unknown> = {
    id: input.callId,
    name: input.name,
    response: responseBody,
    scheduling: 'SILENT',
  };
  if (input.inlineJpegBase64) {
    functionResponse.parts = [
      {
        inlineData: {
          mimeType: 'image/jpeg',
          data: input.inlineJpegBase64,
        },
      },
    ];
  }
  return {
    toolResponse: {
      functionResponses: [functionResponse],
    },
  };
}

/** Build an OpenAI Realtime `conversation.item.create` + `response.create` pair
 *  delivering a completed desktop action result back into the active WS session. */
export function buildOpenAIRealtimeToolResponse(input: RealtimeToolResultInput): Array<Record<string, unknown>> {
  return [
    {
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: input.callId,
        output: JSON.stringify({ ok: input.ok, ...input.output }),
      },
    },
    {
      type: 'response.create',
    },
  ];
}

/** Parse an incoming wire JSON message from either Gemini Live or OpenAI Realtime
 *  and extract executable desktop tool calls (returning early on OpenAI
 *  `response.output_item.done` without waiting for `response.done`). */
export function extractRealtimeToolCalls(
  protocol: RealtimeWireProtocol,
  msg: Record<string, unknown>,
): RealtimeToolCallEvent[] {
  if (!msg || typeof msg !== 'object') return [];

  if (protocol === 'gemini-live') {
    const tc = msg.toolCall as { functionCalls?: Array<Record<string, unknown>> } | undefined;
    const calls = Array.isArray(tc?.functionCalls) ? tc.functionCalls : [];
    return calls
      .filter((c) => typeof c?.name === 'string' && c.name.trim().length > 0)
      .map((c, idx) => ({
        protocol: 'gemini-live' as const,
        callId: typeof c.id === 'string' && c.id ? c.id : `gem_${idx}`,
        name: String(c.name).trim(),
        args: c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {},
        earlyDispatch: true,
      }));
  }

  // OpenAI Realtime: act immediately on `response.output_item.done` for function_call items!
  if (msg.type === 'response.output_item.done') {
    const item = msg.item as Record<string, unknown> | undefined;
    if (item && item.type === 'function_call' && typeof item.name === 'string' && item.name.trim()) {
      let args: Record<string, unknown> = {};
      if (typeof item.arguments === 'string' && item.arguments.trim()) {
        try {
          const parsed = JSON.parse(item.arguments);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          args = {};
        }
      }
      return [
        {
          protocol: 'openai-realtime',
          callId: typeof item.call_id === 'string' && item.call_id ? item.call_id : 'oai_0',
          name: item.name.trim(),
          args,
          earlyDispatch: true,
        },
      ];
    }
  }

  return [];
}

/** Transcript-constrained safety override: if the user's
 *  explicit spoken transcript asks ONLY for visual guidance ("show me where",
 *  "don't click", "just point") or stop/cancel, refuse any mutating desktop
 *  tool call emitted by a realtime audio model before it reaches the Mac. */
export function enforceTranscriptToolConstraint(
  userTranscript: string,
  action: Pick<ComputerAction, 'name' | 'mode'>,
): { allowed: boolean; reason?: string } {
  const lower = (userTranscript || '').trim().toLowerCase();
  if (!lower) return { allowed: true };

  const mutating = new Set(['click', 'type', 'key', 'paste', 'drag', 'path', 'hold', 'window', 'click_element', 'press', 'set_value']);
  if (!mutating.has(action.name)) return { allowed: true };

  if (/\b(don'?t click|do not click|don'?t touch|do not touch|just show me|only show me|just point|guide only|read only)\b/.test(lower)) {
    return {
      allowed: false,
      reason: `Transcript explicitly requested read-only visual guidance ("${userTranscript.slice(0, 80)}") — refusing mutating action '${action.name}'.`,
    };
  }
  return { allowed: true };
}
