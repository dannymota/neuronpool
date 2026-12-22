import { Fragment, type ReactNode } from "react";

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((piece, index) => {
    if (piece.length > 2 && piece.startsWith("`") && piece.endsWith("`")) {
      return (
        <code key={index} className="rounded-sm bg-muted px-1.5 py-0.5">
          {piece.slice(1, -1)}
        </code>
      );
    }
    if (piece.length > 4 && piece.startsWith("**") && piece.endsWith("**")) return <strong key={index}>{piece.slice(2, -2)}</strong>;
    return <Fragment key={index}>{piece}</Fragment>;
  });
}

const BULLET = /^\s*[-*•]\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;

function block(lines: string[], key: string): ReactNode {
  const first = lines[0] ?? "";
  if (/^#{1,6}\s/.test(first) && lines.length === 1) {
    return (
      <p key={key} className="font-bold">
        {inline(first.replace(/^#+\s*/, ""))}
      </p>
    );
  }
  for (const [pattern, List, style] of [
    [BULLET, "ul", "list-disc"],
    [NUMBER, "ol", "list-decimal"],
  ] as const) {
    if (lines.every((line) => pattern.test(line))) {
      return (
        <List key={key} start={List === "ol" ? Number.parseInt(first.trim(), 10) : undefined} className={`flex flex-col gap-1 pl-6 ${style}`}>
          {lines.map((line, index) => (
            <li key={index}>{inline(line.replace(pattern, ""))}</li>
          ))}
        </List>
      );
    }
  }
  return (
    <p key={key} className="whitespace-pre-wrap">
      {inline(lines.join("\n"))}
    </p>
  );
}

function group(text: string): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  const kind = (line: string) => (/^#{1,6}\s/.test(line) ? "h" : BULLET.test(line) ? "b" : NUMBER.test(line) ? "n" : "p");
  for (const line of text.split("\n")) {
    const last = current[current.length - 1];
    if (line.trim() === "" || (last !== undefined && (kind(last) !== kind(line) || kind(line) === "h"))) {
      if (current.length > 0) groups.push(current);
      current = line.trim() === "" ? [] : [line];
    } else current.push(line);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export function Answer({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-3 [overflow-wrap:anywhere]">
      {text.split(/```/).map((part, index) =>
        index % 2 === 1 ? (
          <pre key={index} className="overflow-x-auto rounded-lg bg-muted p-4">
            {part.replace(/^[\w+-]*\n/, "").replace(/\n$/, "")}
          </pre>
        ) : (
          group(part).map((lines, at) => block(lines, `${index}-${at}`))
        ),
      )}
    </div>
  );
}
