"use client";

import { useEffect, useRef, useState } from "react";
import { renderMarkdown } from "@/lib/markdown";

type Role = "user" | "assistant";
type UiMessage = {
  id: string;
  role: Role | "error";
  content: string;
  time: number;
};

const SUGGESTIONS = [
  "How's our pipeline looking for the mining sector this quarter?",
  "Which work orders are still awaiting invoicing?",
  "Prepare a leadership update on deal stages.",
  "Where are collections falling behind?",
];

function timeLabel(ts: number) {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

export default function Chat() {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, loading]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || loading) return;

    const historyForRequest = messages
      .filter((m): m is UiMessage & { role: Role } => m.role !== "error")
      .map((m) => ({ role: m.role, content: m.content }));

    const userMsg: UiMessage = {
      id: uid(),
      role: "user",
      content: trimmed,
      time: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: trimmed, history: historyForRequest }),
      });

      const raw = await res.text();
      const looksLikeJson = raw.trim().startsWith("{");
      let data: unknown = null;
      if (looksLikeJson) {
        try {
          data = JSON.parse(raw);
        } catch {
          // fall through, handled below
        }
      }

      if (!res.ok || !data || typeof (data as any).reply !== "string") {
        const detail =
          data && typeof data === "object" && "reply" in (data as any)
            ? String((data as any).reply)
            : `The agent didn't return a valid response (HTTP ${res.status}). Try again in a moment.`;
        setMessages((prev) => [
          ...prev,
          { id: uid(), role: "error", content: detail, time: Date.now() },
        ]);
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: uid(),
          role: "assistant",
          content: (data as { reply: string }).reply,
          time: Date.now(),
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: uid(),
          role: "error",
          content:
            "Couldn't reach the agent — check your connection and try again.",
          time: Date.now(),
        },
      ]);
    } finally {
      setLoading(false);
      textareaRef.current?.focus();
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(input);
    }
  }

  return (
    <div className="mx-auto flex h-dvh max-w-3xl flex-col px-4 sm:px-6">
      {/* Header */}
      <header className="relative shrink-0 border-b border-border pb-4 pt-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="font-mono text-[0.7rem] font-medium uppercase tracking-[0.18em] text-ink-muted">
              Skylark Drones
            </div>
            <h1 className="mt-1 text-balance text-xl font-semibold text-ink sm:text-2xl">
              Business Intelligence (BI) Agent
            </h1>
            <p className="mt-1 text-sm text-ink-muted">
              Live answers from monday.com — Work Orders &amp; Deals
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5 pt-1">
            <SourceChip label="Work Orders" />
            <SourceChip label="Deals" />
          </div>
        </div>
        <div className="scan-line pointer-events-none absolute -bottom-px left-0 h-px w-full bg-gradient-to-r from-transparent via-accent to-transparent" />
      </header>

      {/* Message list */}
      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto py-6">
        {messages.length === 0 && (
          <EmptyState onPick={(s) => send(s)} />
        )}

        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} />
        ))}

        {loading && <ThinkingBubble />}
      </div>

      {/* Composer */}
      <div className="shrink-0 border-t border-border py-4">
        <div className="flex items-end gap-2 rounded-lg border border-border bg-surface px-3 py-2 shadow-sm focus-within:border-accent">
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask about pipeline, sectors, invoicing, or request a leadership update…"
            className="max-h-36 flex-1 resize-none bg-transparent py-1.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none"
          />
          <button
            onClick={() => send(input)}
            disabled={loading || !input.trim()}
            aria-label="Send message"
            className="flex h-9 shrink-0 items-center justify-center rounded-md bg-accent px-4 text-sm font-medium text-accent-contrast transition-opacity disabled:opacity-40"
          >
            Send
          </button>
        </div>
        <p className="mt-2 text-center text-[0.7rem] text-ink-muted">
          Answers are generated from live monday.com data and may include data-quality notes.
        </p>
      </div>
    </div>
  );
}

function SourceChip({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 font-mono text-[0.65rem] uppercase tracking-wide text-ink-muted">
      <span className="h-1.5 w-1.5 rounded-full bg-accent/70" />
      {label}
    </span>
  );
}

function EmptyState({ onPick }: { onPick: (s: string) => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 py-10 text-center">
      <div className="max-w-sm space-y-2">
        <p className="text-sm font-medium text-ink">
          Ask a founder-level question about the business.
        </p>
        <p className="text-sm text-ink-muted">
          The agent queries both boards live and will ask for clarification if a
          question is ambiguous.
        </p>
      </div>
      <div className="grid w-full max-w-lg grid-cols-1 gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            onClick={() => onPick(s)}
            className="rounded-md border border-border bg-surface px-3 py-2.5 text-left text-[0.8rem] leading-snug text-ink-muted transition-colors hover:border-accent hover:text-ink"
          >
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: UiMessage }) {
  const time = timeLabel(message.time);

  if (message.role === "user") {
    return (
      <div className="message-enter flex justify-end">
        <div className="max-w-[85%] rounded-lg rounded-tr-sm bg-bubble-user px-3.5 py-2.5 text-sm text-ink">
          <p className="whitespace-pre-wrap leading-relaxed">{message.content}</p>
          <div className="tabular mt-1 text-right font-mono text-[0.65rem] text-ink-muted">
            {time}
          </div>
        </div>
      </div>
    );
  }

  if (message.role === "error") {
    return (
      <div className="message-enter flex justify-start">
        <div className="max-w-[85%] rounded-lg rounded-tl-sm border border-error/30 bg-error-bg px-3.5 py-2.5 text-sm text-error">
          {message.content}
        </div>
      </div>
    );
  }

  return (
    <div className="message-enter flex justify-start">
      <div className="max-w-[85%] rounded-lg rounded-tl-sm border border-border bg-surface-raised px-3.5 py-2.5 text-sm text-ink shadow-sm">
        <div className="tabular mb-1.5 font-mono text-[0.65rem] uppercase tracking-wide text-ink-muted">
          Agent · {time}
        </div>
        {renderMarkdown(message.content)}
      </div>
    </div>
  );
}

function ThinkingBubble() {
  return (
    <div className="message-enter flex justify-start">
      <div className="flex items-center gap-1.5 rounded-lg rounded-tl-sm border border-border bg-surface-raised px-3.5 py-3">
        <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-accent [animation-delay:0ms]" />
        <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-accent [animation-delay:150ms]" />
        <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-accent [animation-delay:300ms]" />
      </div>
    </div>
  );
}
