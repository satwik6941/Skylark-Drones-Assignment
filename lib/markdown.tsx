import React from "react";

/**
 * Small, dependency-free renderer for the subset of markdown the agent
 * actually produces: headers, bold/italic/code spans, bullet lists, and GFM
 * pipe tables (the agent uses tables constantly for board data — rendering
 * them as raw "| a | b |" text instead of an actual <table> was a real,
 * reported bug; this is the fix). Not a general-purpose markdown parser by
 * design.
 */

type Alignment = "left" | "center" | "right";

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  // Split on unescaped pipes only (a literal "\|" inside a cell stays literal).
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell));
}

function alignmentFromSeparator(cell: string): Alignment {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

const alignClass: Record<Alignment, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right tabular",
};

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * The agent's reply text isn't fully trusted input (it reflects live
 * monday.com data plus LLM output influenced by the user's own message), so
 * a markdown link's URL must never be dropped straight into an <a href>
 * without validation — a "javascript:" or "data:" scheme there is a real XSS
 * vector. Only http(s)/mailto links are rendered as clickable; anything else
 * degrades to plain text.
 */
function sanitizeHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl, "https://placeholder.invalid");
    if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) return null;
    return rawUrl;
  } catch {
    return null;
  }
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  // Link must come first in the alternation so "[**bold**](url)" doesn't get
  // mis-split by the bold pattern before the link pattern gets a chance.
  const pattern = /(\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let i = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;
    const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
    const safeHref = linkMatch ? sanitizeHref(linkMatch[2]) : null;
    if (linkMatch && safeHref) {
      parts.push(
        <a
          key={key}
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          {linkMatch[1]}
        </a>
      );
    } else if (linkMatch) {
      // Matched link syntax but the URL scheme wasn't allowlisted (e.g.
      // "javascript:", "data:") — show the link text as plain text rather
      // than silently dropping the whole token or rendering a dead link.
      parts.push(linkMatch[1]);
    } else if (token.startsWith("**")) {
      parts.push(
        <strong key={key} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("`")) {
      parts.push(
        <code
          key={key}
          className="rounded bg-code px-1.5 py-0.5 font-mono text-[0.85em]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else {
      parts.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

export function renderMarkdown(source: string): React.ReactNode {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let listBuffer: string[] = [];
  let blockKey = 0;

  const flushList = () => {
    if (listBuffer.length === 0) return;
    blocks.push(
      <ul key={`ul-${blockKey++}`} className="my-1.5 ml-4 list-disc space-y-1">
        {listBuffer.map((item, idx) => (
          <li key={idx}>{renderInline(item, `li-${blockKey}-${idx}`)}</li>
        ))}
      </ul>
    );
    listBuffer = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trimEnd();
    const bulletMatch = /^\s*[-*]\s+(.*)$/.exec(line);

    if (bulletMatch) {
      listBuffer.push(bulletMatch[1]);
      continue;
    }
    flushList();

    if (line.trim() === "") {
      continue;
    }

    // GFM pipe table: a "|...|" row immediately followed by a separator row
    // ("|---|:--:|---:|") starts a table; consume rows until one no longer
    // looks like a table row.
    if (line.trim().startsWith("|") && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
      const headerCells = splitTableRow(line);
      const alignments = splitTableRow(lines[i + 1]).map(alignmentFromSeparator);
      const bodyRows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim().startsWith("|")) {
        bodyRows.push(splitTableRow(lines[j]));
        j++;
      }
      const tableKey = `table-${blockKey++}`;
      blocks.push(
        <div key={tableKey} className="my-2 overflow-x-auto rounded-md border border-border">
          <table className="w-full border-collapse text-[0.85em]">
            <thead>
              <tr className="bg-code">
                {headerCells.map((cell, ci) => (
                  <th
                    key={ci}
                    className={`border-b border-border px-2.5 py-1.5 font-semibold text-ink ${alignClass[alignments[ci] ?? "left"]}`}
                  >
                    {renderInline(cell, `${tableKey}-h-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri} className={ri % 2 === 1 ? "bg-code/40" : undefined}>
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className={`border-b border-border px-2.5 py-1.5 text-ink-muted last:border-b-0 ${alignClass[alignments[ci] ?? "left"]}`}
                    >
                      {renderInline(cell, `${tableKey}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      i = j - 1;
      continue;
    }

    const h3 = /^###\s+(.*)$/.exec(line);
    const h2 = /^##\s+(.*)$/.exec(line);
    const h1 = /^#\s+(.*)$/.exec(line);

    if (h3) {
      blocks.push(
        <h3 key={`h-${blockKey++}`} className="mt-2 text-[0.95em] font-semibold text-ink">
          {renderInline(h3[1], `h3-${blockKey}`)}
        </h3>
      );
    } else if (h2) {
      blocks.push(
        <h2
          key={`h-${blockKey++}`}
          className="mt-2 font-mono text-[0.72em] font-semibold uppercase tracking-[0.08em] text-ink-muted"
        >
          {renderInline(h2[1], `h2-${blockKey}`)}
        </h2>
      );
    } else if (h1) {
      blocks.push(
        <h1 key={`h-${blockKey++}`} className="mt-1 text-[1.05em] font-semibold text-ink">
          {renderInline(h1[1], `h1-${blockKey}`)}
        </h1>
      );
    } else {
      blocks.push(
        <p key={`p-${blockKey++}`} className="leading-relaxed">
          {renderInline(line, `p-${blockKey}`)}
        </p>
      );
    }
  }
  flushList();

  return <div className="space-y-1.5">{blocks}</div>;
}
