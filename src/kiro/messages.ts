export * as KiroMessages from "./messages.js"

// New for kiro-agent (no claude-agent counterpart).
// The code adapted from claude-agent reads Claude Agent SDK messages. KiroSession builds the same shapes from ACP
// `session/update` notifications, so sessions.ts, the stream converter and the error mapper keep their logic. Only the
// fields that code reads are declared here.

export interface Usage {
  readonly input_tokens?: number | null
  readonly cache_read_input_tokens?: number | null
  readonly cache_creation_input_tokens?: number | null
  readonly output_tokens?: number
}

export type AssistantBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | { readonly type: "tool_use"; readonly id: string; name: string; readonly input: unknown }

export type StreamEvent =
  | { readonly type: "message_start"; readonly message: { readonly id: string; readonly model: string; readonly usage: Usage } }
  | {
      readonly type: "content_block_start"
      readonly index: number
      readonly content_block: { readonly type: "text"; readonly text: string } | { readonly type: "thinking"; readonly thinking: string }
    }
  | {
      readonly type: "content_block_delta"
      readonly index: number
      readonly delta: { readonly type: "text_delta"; readonly text: string } | { readonly type: "thinking_delta"; readonly thinking: string }
    }
  | { readonly type: "content_block_stop"; readonly index: number }
  | { readonly type: "message_delta"; readonly usage: Usage }
  | { readonly type: "message_stop" }

export interface StreamEventMessage {
  readonly type: "stream_event"
  readonly parent_tool_use_id: null
  readonly event: StreamEvent
}

export interface AssistantMessage {
  readonly type: "assistant"
  readonly uuid: string
  readonly session_id: string
  readonly parent_tool_use_id: null
  readonly error?: string
  readonly message: { readonly id: string; readonly content: AssistantBlock[]; readonly usage: Usage }
}

export type ResultMessage =
  | {
      readonly type: "result"
      readonly subtype: "success"
      readonly is_error: boolean
      readonly result: string
      readonly stop_reason: string | null
      readonly num_turns: number
      readonly usage: Usage
      /** Kiro bills in credits, not tokens. */
      readonly credits?: number
    }
  | {
      readonly type: "result"
      readonly subtype: "error_during_execution"
      readonly is_error: true
      readonly errors: string[]
      readonly stop_reason: string | null
      readonly num_turns: number
      readonly usage: Usage
    }

export type Message = StreamEventMessage | AssistantMessage | ResultMessage

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max"
