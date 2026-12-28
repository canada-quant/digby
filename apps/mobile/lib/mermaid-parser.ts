/**
 * mermaid-parser — pure, DOM-free Mermaid diagram classifier and native SVG
 * layout engine for Digby mobile (pie, flowchart/graph, and sequenceDiagram).
 *
 * Complex or exotic Mermaid diagram types (Gantt, Sankey, Mindmap, etc.) still
 * receive accurate diagram kind detection and gracefully render in a framed
 * source card with Copy. Never uses a WebView.
 */

export const MAX_MERMAID_CHARS = 20_000;

export function isMermaidFenceLang(lang: string | null | undefined): boolean {
  const k = (lang || '').trim().toLowerCase();
  return k === 'mermaid' || k === 'mmd';
}

const DIAGRAM_KINDS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:flowchart|graph)\b/i, 'Flowchart'],
  [/^sequenceDiagram\b/i, 'Sequence diagram'],
  [/^classDiagram(?:-v2)?\b/i, 'Class diagram'],
  [/^stateDiagram(?:-v2)?\b/i, 'State diagram'],
  [/^erDiagram\b/i, 'Entity relationship'],
  [/^journey\b/i, 'User journey'],
  [/^gantt\b/i, 'Gantt chart'],
  [/^pie\b/i, 'Pie chart'],
  [/^quadrantChart\b/i, 'Quadrant chart'],
  [/^requirementDiagram\b/i, 'Requirements'],
  [/^gitGraph\b/i, 'Git graph'],
  [/^C4(?:Context|Container|Component|Dynamic|Deployment)\b/i, 'C4 diagram'],
  [/^mindmap\b/i, 'Mind map'],
  [/^timeline\b/i, 'Timeline'],
  [/^sankey-beta\b/i, 'Sankey diagram'],
  [/^xychart-beta\b/i, 'Chart'],
  [/^block-beta\b/i, 'Block diagram'],
  [/^packet-beta\b/i, 'Packet diagram'],
  [/^architecture-beta\b/i, 'Architecture'],
  [/^kanban\b/i, 'Kanban'],
  [/^radar-beta\b/i, 'Radar chart'],
  [/^treemap-beta\b/i, 'Treemap'],
];

function stripPreambleLines(source: string): string[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---') inFrontmatter = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith('%%')) continue;
    out.push(trimmed);
  }
  return out;
}

export function mermaidDiagramKind(source: string): string {
  const lines = stripPreambleLines(source || '');
  const first = lines[0] ?? '';
  for (const [re, label] of DIAGRAM_KINDS) {
    if (re.test(first)) return label;
  }
  return 'Diagram';
}

// ── Pie Diagram ─────────────────────────────────────────────────────────────

export interface MermaidPieDiagram {
  kind: 'pie';
  title?: string;
  showData: boolean;
  slices: Array<{ label: string; value: number }>;
}

export function parseMermaidPie(source: string): MermaidPieDiagram | null {
  const lines = stripPreambleLines(source);
  if (lines.length === 0 || !/^pie\b/i.test(lines[0])) return null;
  let showData = /\bshowData\b/i.test(lines[0]);
  let title: string | undefined;
  const headerTitle = lines[0].match(/\btitle\s+(.+)$/i);
  if (headerTitle?.[1]) title = headerTitle[1].trim();

  const slices: Array<{ label: string; value: number }> = [];
  for (const line of lines.slice(1)) {
    if (/^title\s+/i.test(line)) {
      title = line.replace(/^title\s+/i, '').trim();
      continue;
    }
    if (/^showData$/i.test(line)) {
      showData = true;
      continue;
    }
    const m = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*$/.exec(line);
    if (m) {
      const value = Number(m[2]);
      if (Number.isFinite(value) && value > 0) {
        slices.push({ label: m[1].trim(), value });
      }
    }
  }
  if (slices.length === 0) return null;
  return { kind: 'pie', title, showData, slices: slices.slice(0, 16) };
}

// ── Flowchart / Graph Diagram ───────────────────────────────────────────────

export type FlowNodeShape = 'rect' | 'round' | 'stadium' | 'diamond' | 'circle';

export interface FlowNode {
  id: string;
  label: string;
  shape: FlowNodeShape;
  layer: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
  thick: boolean;
  hasArrow: boolean;
}

export interface MermaidFlowchartDiagram {
  kind: 'flowchart';
  direction: 'TD' | 'LR';
  nodes: FlowNode[];
  edges: FlowEdge[];
  width: number;
  height: number;
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseNodeToken(raw: string): { id: string; label?: string; shape?: FlowNodeShape } | null {
  const s = raw.trim().replace(/;$/, '').trim();
  if (!s) return null;

  // Match shapes from most specific to simplest:
  // id([label]) stadium, id((label)) circle, id[label] rect, id(label) round, id{label} diamond
  const patterns: Array<[RegExp, FlowNodeShape]> = [
    [/^([A-Za-z0-9_.-]+)\(\[([\s\S]+?)\]\)$/, 'stadium'],
    [/^([A-Za-z0-9_.-]+)\(\(([\s\S]+?)\)\)$/, 'circle'],
    [/^([A-Za-z0-9_.-]+)\[\[([\s\S]+?)\]\]$/, 'rect'],
    [/^([A-Za-z0-9_.-]+)\[([\s\S]+?)\]$/, 'rect'],
    [/^([A-Za-z0-9_.-]+)\(([\s\S]+?)\)$/, 'round'],
    [/^([A-Za-z0-9_.-]+)\{([\s\S]+?)\}$/, 'diamond'],
  ];

  for (const [re, shape] of patterns) {
    const m = re.exec(s);
    if (m) {
      const label = unquote(m[2]).replace(/<br\s*\/?>/gi, ' ');
      return { id: m[1], label: label || m[1], shape };
    }
  }

  const bare = /^([A-Za-z0-9_.-]+)$/.exec(s);
  if (bare) return { id: bare[1] };
  return null;
}

const EDGE_RE =
  /^(.*?)\s*(-->|---|-\.->|-\.-|==>|===|--\s+([^-\n]+?)\s+-->|-\.\s+([^.\n]+?)\s+\.->)\s*(?:\|([^|\n]+)\|)?\s*(.+)$/;

export function parseMermaidFlowchart(source: string): MermaidFlowchartDiagram | null {
  const lines = stripPreambleLines(source);
  if (lines.length === 0) return null;
  const header = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(lines[0]);
  if (!header && !/^(?:flowchart|graph)\b/i.test(lines[0])) return null;
  const rawDir = (header?.[1] || 'TD').toUpperCase();
  const direction: 'TD' | 'LR' = rawDir === 'LR' || rawDir === 'RL' ? 'LR' : 'TD';

  const nodeMap = new Map<string, { id: string; label: string; shape: FlowNodeShape }>();
  const edges: FlowEdge[] = [];

  const ensureNode = (tok: { id: string; label?: string; shape?: FlowNodeShape }) => {
    const existing = nodeMap.get(tok.id);
    if (!existing) {
      nodeMap.set(tok.id, {
        id: tok.id,
        label: tok.label ?? tok.id,
        shape: tok.shape ?? 'rect',
      });
    } else {
      if (tok.label && existing.label === existing.id) existing.label = tok.label;
      if (tok.shape && existing.shape === 'rect') existing.shape = tok.shape;
    }
  };

  for (const rawLine of lines.slice(1)) {
    const line = rawLine.replace(/;$/, '').trim();
    if (
      !line ||
      /^(?:subgraph\b|end$|classDef\b|class\b|style\b|linkStyle\b|click\b|direction\b)/i.test(line)
    ) {
      continue;
    }
    const em = EDGE_RE.exec(line);
    if (em) {
      const leftRaw = em[1].trim();
      const op = em[2];
      const inlineLabel = (em[3] || em[4] || em[5] || '').trim();
      const rightRaw = em[6].trim();

      // Support simple chained edge A --> B --> C by splitting if rightRaw also contains an edge
      const leftTok = parseNodeToken(leftRaw);
      const rightTok = parseNodeToken(rightRaw);
      if (leftTok && rightTok) {
        ensureNode(leftTok);
        ensureNode(rightTok);
        edges.push({
          from: leftTok.id,
          to: rightTok.id,
          label: inlineLabel ? unquote(inlineLabel) : undefined,
          dashed: op.includes('.'),
          thick: op.includes('='),
          hasArrow: op.includes('>'),
        });
        continue;
      }
    }
    const solo = parseNodeToken(line);
    if (solo && solo.label) {
      ensureNode(solo);
    }
  }

  if (nodeMap.size === 0 || nodeMap.size > 36) return null;

  // Compute topological layers (BFS from zero in-degree roots, cycle-safe)
  const ids = Array.from(nodeMap.keys());
  const inDeg = new Map<string, number>(ids.map((id) => [id, 0]));
  const adj = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const layerOf = new Map<string, number>();
  const queue: string[] = [];
  for (const id of ids) {
    if ((inDeg.get(id) ?? 0) === 0) {
      layerOf.set(id, 0);
      queue.push(id);
    }
  }
  if (queue.length === 0 && ids.length > 0) {
    layerOf.set(ids[0], 0);
    queue.push(ids[0]);
  }

  let visited = 0;
  while (queue.length > 0 && visited < ids.length * 4) {
    const cur = queue.shift()!;
    visited++;
    const curLayer = layerOf.get(cur) ?? 0;
    for (const nxt of adj.get(cur) ?? []) {
      const prev = layerOf.get(nxt);
      if (prev === undefined || (prev < curLayer + 1 && curLayer + 1 < ids.length)) {
        layerOf.set(nxt, curLayer + 1);
        queue.push(nxt);
      }
    }
  }
  for (const id of ids) {
    if (!layerOf.has(id)) layerOf.set(id, 0);
  }

  // Group nodes by layer
  const layers = new Map<number, string[]>();
  for (const id of ids) {
    const l = layerOf.get(id) ?? 0;
    const arr = layers.get(l) ?? [];
    arr.push(id);
    layers.set(l, arr);
  }

  const sortedLayerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
  const pad = 20;
  const nodeH = 42;
  const hGap = 24;
  const vGap = 46;

  const measureW = (label: string, shape: FlowNodeShape) => {
    const chars = Math.min(label.length, 26);
    const base = Math.max(82, Math.min(184, chars * 7.6 + 26));
    return shape === 'diamond' ? Math.max(base + 14, 108) : base;
  };

  const nodes: FlowNode[] = [];
  let maxX = 0;
  let maxY = 0;

  if (direction === 'TD') {
    const rowWidths = sortedLayerKeys.map((lk) => {
      const list = layers.get(lk) ?? [];
      return list.reduce((sum, id, i) => {
        const n = nodeMap.get(id)!;
        return sum + measureW(n.label, n.shape) + (i > 0 ? hGap : 0);
      }, 0);
    });
    const contentW = Math.max(240, ...rowWidths);
    sortedLayerKeys.forEach((lk, li) => {
      const list = layers.get(lk) ?? [];
      const rowW = rowWidths[li];
      let x = pad + (contentW - rowW) / 2;
      const y = pad + li * (nodeH + vGap);
      list.forEach((id, oi) => {
        const n = nodeMap.get(id)!;
        const w = measureW(n.label, n.shape);
        const h = n.shape === 'diamond' ? 50 : nodeH;
        nodes.push({ id, label: n.label, shape: n.shape, layer: li, order: oi, x, y, width: w, height: h });
        maxX = Math.max(maxX, x + w);
        maxY = Math.max(maxY, y + h);
        x += w + hGap;
      });
    });
  } else {
    const colWidths = sortedLayerKeys.map((lk) => {
      const list = layers.get(lk) ?? [];
      return Math.max(
        96,
        ...list.map((id) => {
          const n = nodeMap.get(id)!;
          return measureW(n.label, n.shape);
        })
      );
    });
    const maxColH = Math.max(
      1,
      ...sortedLayerKeys.map((lk) => (layers.get(lk)?.length ?? 1) * (nodeH + 22) - 22)
    );
    let x = pad;
    sortedLayerKeys.forEach((lk, li) => {
      const list = layers.get(lk) ?? [];
      const colW = colWidths[li];
      const colH = list.length * (nodeH + 22) - 22;
      let y = pad + (maxColH - colH) / 2;
      list.forEach((id, oi) => {
        const n = nodeMap.get(id)!;
        const w = measureW(n.label, n.shape);
        const h = n.shape === 'diamond' ? 48 : nodeH;
        const nx = x + (colW - w) / 2;
        nodes.push({ id, label: n.label, shape: n.shape, layer: li, order: oi, x: nx, y, width: w, height: h });
        maxX = Math.max(maxX, nx + w);
        maxY = Math.max(maxY, y + h);
        y += nodeH + 22;
      });
      x += colW + 46;
    });
  }

  return {
    kind: 'flowchart',
    direction,
    nodes,
    edges,
    width: Math.round(maxX + pad),
    height: Math.round(maxY + pad),
  };
}

// ── Sequence Diagram ────────────────────────────────────────────────────────

export interface SeqParticipant {
  id: string;
  label: string;
  x: number;
  width: number;
}

export interface SeqMessage {
  from: string;
  to: string;
  text: string;
  dashed: boolean;
  y: number;
}

export interface MermaidSequenceDiagram {
  kind: 'sequence';
  participants: SeqParticipant[];
  messages: SeqMessage[];
  width: number;
  height: number;
}

const SEQ_DECL_RE = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i;
const SEQ_MSG_RE =
  /^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.*)$/;

export function parseMermaidSequence(source: string): MermaidSequenceDiagram | null {
  const lines = stripPreambleLines(source);
  if (lines.length === 0 || !/^sequenceDiagram\b/i.test(lines[0])) return null;

  const participantOrder: string[] = [];
  const labels = new Map<string, string>();
  const ensure = (id: string, label?: string) => {
    if (!labels.has(id)) {
      participantOrder.push(id);
      labels.set(id, label?.trim() || id);
    } else if (label?.trim()) {
      labels.set(id, label.trim());
    }
  };

  const rawMsgs: Array<{ from: string; to: string; text: string; dashed: boolean }> = [];
  for (const line of lines.slice(1)) {
    const dm = SEQ_DECL_RE.exec(line);
    if (dm) {
      ensure(dm[1], dm[2]);
      continue;
    }
    const mm = SEQ_MSG_RE.exec(line);
    if (mm) {
      const from = mm[1];
      const arrow = mm[2];
      const to = mm[3];
      const text = mm[4].trim();
      ensure(from);
      ensure(to);
      rawMsgs.push({ from, to, text, dashed: arrow.startsWith('--') });
    }
  }

  if (participantOrder.length < 2 || rawMsgs.length === 0 || participantOrder.length > 10) return null;

  const pad = 16;
  const colGap = 24;
  let x = pad;
  const participants: SeqParticipant[] = participantOrder.map((id) => {
    const label = labels.get(id) ?? id;
    const w = Math.max(84, Math.min(144, label.length * 7.5 + 24));
    const p: SeqParticipant = { id, label, x, width: w };
    x += w + colGap;
    return p;
  });

  const topHeaderH = 36;
  const rowStep = 44;
  let y = pad + topHeaderH + 28;
  const messages: SeqMessage[] = rawMsgs.slice(0, 30).map((m) => {
    const msg: SeqMessage = { ...m, y };
    y += m.from === m.to ? rowStep + 10 : rowStep;
    return msg;
  });

  const width = Math.round(x - colGap + pad);
  const height = Math.round(y + 18);

  return { kind: 'sequence', participants, messages, width, height };
}

export type ParsedMermaidDiagram =
  | MermaidPieDiagram
  | MermaidFlowchartDiagram
  | MermaidSequenceDiagram
  | { kind: 'unsupported'; label: string };

export function parseMermaidDiagram(source: string): ParsedMermaidDiagram {
  if (!source || source.length > MAX_MERMAID_CHARS) {
    return { kind: 'unsupported', label: mermaidDiagramKind(source || '') };
  }
  const pie = parseMermaidPie(source);
  if (pie) return pie;
  const seq = parseMermaidSequence(source);
  if (seq) return seq;
  const flow = parseMermaidFlowchart(source);
  if (flow) return flow;
  return { kind: 'unsupported', label: mermaidDiagramKind(source) };
}
