/**
 * mermaid-fence — PURE helpers behind the in-chat diagram renderer
 * (feedback ticket 3d674f10, owner ask 2026-11-10: "shouldn't we have in chat
 * rendered graphs / charts / many different visuals with a simple UI?").
 *
 * Before this: a ```mermaid fence in an answer rendered as PLAINTEXT (the chat
 * code block has no mermaid branch — `KNOWN_LANGS` does not list it, so it fell
 * back to a `text` block), and a `mermaid` canvas showed the raw source plus a
 * "paste this at mermaid.live" hint. Both now render the diagram in-app through
 * `MermaidDiagram`; these helpers keep the language/kind/size logic testable in
 * the node-environment vitest suite (no DOM, no mermaid chunk).
 */

/** The fence language token that routes a code block to the diagram renderer.
 *  `mmd` is the diagram tooling's own file extension and is accepted as an
 *  alias so a model that learned it elsewhere still renders. */
export const MERMAID_FENCE_LANGS: readonly string[] = ['mermaid', 'mmd'];

/** Hard ceiling on the source we will parse. A diagram's source is small; a
 *  runaway block (a pasted file, a 100k-token fence) is not a diagram and must
 *  not stall the chat with a parser pass on every streaming tick. */
export const MERMAID_MAX_SOURCE_CHARS = 20_000;

/** True when a code-fence language token should render as a diagram. */
export function isMermaidFenceLanguage(lang?: string | null): boolean {
  if (!lang) return false;
  return MERMAID_FENCE_LANGS.includes(lang.trim().toLowerCase());
}

/**
 * Normalize fence content: drop a wrapping ``` fence pair (a canvas's content
 * may store the fence the model wrote) and trim. Never rewrites the diagram
 * body itself — mermaid's parser is the only authority on validity.
 */
export function normalizeMermaidSource(code: string): string {
  return (code || '')
    .replace(/^\s*```[a-zA-Z0-9-]*\s*\n?/, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();
}

/** True when the source is worth handing to the parser. */
export function isRenderableMermaidSource(code: string): boolean {
  const src = normalizeMermaidSource(code);
  return src.length > 0 && src.length <= MERMAID_MAX_SOURCE_CHARS;
}

/**
 * A short human label for the diagram type, so the frame says what the reader
 * is looking at instead of a raw language token. Keyed on the first diagram
 * keyword mermaid itself keys on; anything unrecognized reads "Diagram".
 */
const KIND_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\s*(?:graph|flowchart)\b/i, 'Flowchart'],
  [/^\s*sequenceDiagram\b/i, 'Sequence diagram'],
  [/^\s*classDiagram\b/i, 'Class diagram'],
  [/^\s*stateDiagram/i, 'State diagram'],
  [/^\s*erDiagram\b/i, 'Entity relationship'],
  [/^\s*journey\b/i, 'User journey'],
  [/^\s*gantt\b/i, 'Gantt chart'],
  [/^\s*pie\b/i, 'Pie chart'],
  [/^\s*quadrantChart\b/i, 'Quadrant chart'],
  [/^\s*requirementDiagram\b/i, 'Requirements'],
  [/^\s*gitGraph\b/i, 'Git graph'],
  [/^\s*(?:C4Context|C4Container|C4Component|C4Dynamic|C4Deployment)\b/i, 'C4 diagram'],
  [/^\s*mindmap\b/i, 'Mind map'],
  [/^\s*timeline\b/i, 'Timeline'],
  [/^\s*zenuml\b/i, 'Sequence diagram'],
  [/^\s*sankey/i, 'Sankey diagram'],
  [/^\s*xychart(-beta)?\b/i, 'Chart'],
  [/^\s*block(-beta)?\b/i, 'Block diagram'],
  [/^\s*packet(-beta)?\b/i, 'Packet diagram'],
  [/^\s*architecture(-beta)?\b/i, 'Architecture'],
  [/^\s*kanban\b/i, 'Kanban'],
  [/^\s*radar(-beta)?\b/i, 'Radar chart'],
  [/^\s*treemap/i, 'Treemap'],
];

export function diagramKindLabel(code: string): string {
  const src = normalizeMermaidSource(code);
  for (const [re, label] of KIND_LABELS) if (re.test(src)) return label;
  return 'Diagram';
}

/** The parse error as one short line for the frame's note (never a stack). */
export function shortDiagramError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const first = raw.split('\n').map((l) => l.trim()).find(Boolean) || 'Could not render this diagram';
  return first.length > 220 ? `${first.slice(0, 217)}…` : first;
}