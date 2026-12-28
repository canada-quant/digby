import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isMermaidFenceLang,
  mermaidDiagramKind,
  parseMermaidDiagram,
} from './mermaid-parser';

describe('mermaid-parser (native SVG diagrams)', () => {
  it('detects mermaid fence languages and diagram kinds including frontmatter', () => {
    assert.equal(isMermaidFenceLang('mermaid'), true);
    assert.equal(isMermaidFenceLang('mmd'), true);
    assert.equal(isMermaidFenceLang('json'), false);

    assert.equal(mermaidDiagramKind('---\ntitle: Test\n---\n%% comment\nflowchart TD\nA-->B'), 'Flowchart');
    assert.equal(mermaidDiagramKind('sequenceDiagram\nAlice->>Bob: Hi'), 'Sequence diagram');
    assert.equal(mermaidDiagramKind('gantt\n  title Schedule'), 'Gantt chart');
  });

  it('parses pie diagrams into native slice data', () => {
    const parsed = parseMermaidDiagram(`pie showData
      title Browser Share
      "Safari" : 52
      "Chrome" : 38
      "Firefox" : 10`);
    assert.equal(parsed.kind, 'pie');
    if (parsed.kind !== 'pie') return;
    assert.equal(parsed.title, 'Browser Share');
    assert.equal(parsed.showData, true);
    assert.equal(parsed.slices.length, 3);
    assert.equal(parsed.slices[0].value, 52);
  });

  it('parses flowcharts with shapes, labels, and computes layered layout coordinates', () => {
    const parsed = parseMermaidDiagram(`flowchart TD
      A([Start]) --> B{Approved?}
      B -->|Yes| C[Send Email]
      B -.->|No| D(Revise Draft)`);
    assert.equal(parsed.kind, 'flowchart');
    if (parsed.kind !== 'flowchart') return;
    assert.equal(parsed.direction, 'TD');
    assert.equal(parsed.nodes.length, 4);
    assert.equal(parsed.edges.length, 3);
    const b = parsed.nodes.find((n) => n.id === 'B');
    assert.equal(b?.shape, 'diamond');
    assert.ok(parsed.width > 200 && parsed.height > 150);
    assert.equal(parsed.edges[2].dashed, true);
    assert.equal(parsed.edges[2].label, 'No');
  });

  it('parses sequence diagrams with participants and solid/dashed arrows', () => {
    const parsed = parseMermaidDiagram(`sequenceDiagram
      participant U as User
      participant D as Digby
      U->>D: Draft email to Alice
      D-->>U: Gmail draft ready`);
    assert.equal(parsed.kind, 'sequence');
    if (parsed.kind !== 'sequence') return;
    assert.equal(parsed.participants.length, 2);
    assert.equal(parsed.participants[0].label, 'User');
    assert.equal(parsed.messages.length, 2);
    assert.equal(parsed.messages[1].dashed, true);
  });

  it('returns unsupported with accurate kind label for gantt/mindmap', () => {
    const parsed = parseMermaidDiagram('gantt\n  title Roadmap\n  section Q1\n  Ship :a1, 2026-01-01, 30d');
    assert.equal(parsed.kind, 'unsupported');
    if (parsed.kind !== 'unsupported') return;
    assert.equal(parsed.label, 'Gantt chart');
  });
});
