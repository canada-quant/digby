/**
 * MermaidDiagramCard — pure-native react-native-svg renderer for ```mermaid /
 * ```mmd fenced diagrams (pie, flowchart/graph, sequenceDiagram) with framed
 * diagram-kind header, View source toggle, and Copy button. Zero WebView.
 */

import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Line, Path, Polygon, Rect, Text as SvgText } from 'react-native-svg';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Check, Code2, Copy, Eye, GitBranch } from 'lucide-react-native';
import {
  mermaidDiagramKind,
  parseMermaidDiagram,
  type FlowNode,
  type MermaidFlowchartDiagram,
  type MermaidPieDiagram,
  type MermaidSequenceDiagram,
} from '../../lib/mermaid-parser';
import { seriesColor } from '../../lib/chart-layout';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

function arrowHeadPoints(x2: number, y2: number, angle: number, size = 7): string {
  const a1 = angle - Math.PI / 6;
  const a2 = angle + Math.PI / 6;
  const p1x = x2 - size * Math.cos(a1);
  const p1y = y2 - size * Math.sin(a1);
  const p2x = x2 - size * Math.cos(a2);
  const p2y = y2 - size * Math.sin(a2);
  return `${x2},${y2} ${p1x.toFixed(1)},${p1y.toFixed(1)} ${p2x.toFixed(1)},${p2y.toFixed(1)}`;
}

function FlowchartSvg({ diagram }: { diagram: MermaidFlowchartDiagram }) {
  const { colors, dark } = useTheme();
  const nodeById = useMemo(() => {
    const m = new Map<string, FlowNode>();
    for (const n of diagram.nodes) m.set(n.id, n);
    return m;
  }, [diagram.nodes]);

  const edgeStroke = dark ? '#8B95A5' : '#64748B';
  const nodeFill = dark ? '#24272E' : '#F8FAFC';
  const nodeStroke = dark ? '#4B5563' : '#CBD5E1';
  const diamondFill = dark ? '#27243A' : '#EEF2FF';
  const diamondStroke = dark ? '#818CF8' : '#6366F1';

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <Svg width={diagram.width} height={diagram.height}>
        {/* Edges first so nodes paint cleanly above connectors */}
        {diagram.edges.map((e, idx) => {
          const from = nodeById.get(e.from);
          const to = nodeById.get(e.to);
          if (!from || !to) return null;

          let x1: number;
          let y1: number;
          let x2: number;
          let y2: number;
          if (diagram.direction === 'LR') {
            x1 = from.x + from.width;
            y1 = from.y + from.height / 2;
            x2 = to.x;
            y2 = to.y + to.height / 2;
          } else {
            x1 = from.x + from.width / 2;
            y1 = from.y + from.height;
            x2 = to.x + to.width / 2;
            y2 = to.y;
          }
          const midX = (x1 + x2) / 2;
          const midY = (y1 + y2) / 2;
          const d =
            diagram.direction === 'LR'
              ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
              : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
          const angle = Math.atan2(y2 - (diagram.direction === 'LR' ? y2 : midY), x2 - (diagram.direction === 'LR' ? midX : x2));
          const safeAngle = Number.isFinite(angle) && (x2 !== x1 || y2 !== y1)
            ? Math.atan2(y2 - y1, x2 - x1)
            : diagram.direction === 'LR'
              ? 0
              : Math.PI / 2;

          return (
            <G key={`e-${idx}`}>
              <Path
                d={d}
                fill="none"
                stroke={edgeStroke}
                strokeWidth={e.thick ? 2.5 : 1.5}
                strokeDasharray={e.dashed ? '5,4' : undefined}
              />
              {e.hasArrow ? (
                <Polygon points={arrowHeadPoints(x2, y2, safeAngle, 7)} fill={edgeStroke} />
              ) : null}
              {e.label ? (
                <G>
                  <Rect
                    x={midX - Math.min(48, e.label.length * 3.8 + 8)}
                    y={midY - 9}
                    width={Math.min(96, e.label.length * 7.6 + 16)}
                    height={17}
                    rx={4}
                    fill={colors.raised}
                    stroke={colors.border}
                    strokeWidth={0.75}
                  />
                  <SvgText
                    x={midX}
                    y={midY + 3}
                    fontSize={10}
                    fill={colors.textMuted}
                    textAnchor="middle"
                  >
                    {e.label.length > 14 ? `${e.label.slice(0, 13)}…` : e.label}
                  </SvgText>
                </G>
              ) : null}
            </G>
          );
        })}

        {/* Nodes */}
        {diagram.nodes.map((n) => {
          const cx = n.x + n.width / 2;
          const cy = n.y + n.height / 2;
          const displayLabel = n.label.length > 24 ? `${n.label.slice(0, 23)}…` : n.label;

          return (
            <G key={`n-${n.id}`}>
              {n.shape === 'diamond' ? (
                <Polygon
                  points={`${cx},${n.y} ${n.x + n.width},${cy} ${cx},${n.y + n.height} ${n.x},${cy}`}
                  fill={diamondFill}
                  stroke={diamondStroke}
                  strokeWidth={1.3}
                />
              ) : n.shape === 'circle' ? (
                <Circle
                  cx={cx}
                  cy={cy}
                  r={Math.min(n.width, n.height) / 2}
                  fill={nodeFill}
                  stroke={nodeStroke}
                  strokeWidth={1.3}
                />
              ) : (
                <Rect
                  x={n.x}
                  y={n.y}
                  width={n.width}
                  height={n.height}
                  rx={n.shape === 'stadium' ? n.height / 2 : n.shape === 'round' ? 12 : 6}
                  fill={nodeFill}
                  stroke={nodeStroke}
                  strokeWidth={1.3}
                />
              )}
              <SvgText
                x={cx}
                y={cy + 4}
                fontSize={11.5}
                fontWeight="500"
                fill={colors.text}
                textAnchor="middle"
              >
                {displayLabel}
              </SvgText>
            </G>
          );
        })}
      </Svg>
    </ScrollView>
  );
}

function SequenceSvg({ diagram }: { diagram: MermaidSequenceDiagram }) {
  const { colors, dark } = useTheme();
  const centerById = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of diagram.participants) m.set(p.id, p.x + p.width / 2);
    return m;
  }, [diagram.participants]);

  const lifelineColor = dark ? '#4B5563' : '#CBD5E1';
  const arrowColor = dark ? '#93C5FD' : '#2563EB';
  const boxFill = dark ? '#24272E' : '#F8FAFC';

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <Svg width={diagram.width} height={diagram.height}>
        {/* Lifelines & participant headers */}
        {diagram.participants.map((p) => {
          const cx = p.x + p.width / 2;
          return (
            <G key={`p-${p.id}`}>
              <Line
                x1={cx}
                y1={50}
                x2={cx}
                y2={diagram.height - 10}
                stroke={lifelineColor}
                strokeWidth={1.25}
                strokeDasharray="4,4"
              />
              <Rect
                x={p.x}
                y={14}
                width={p.width}
                height={34}
                rx={8}
                fill={boxFill}
                stroke={colors.borderStrong}
                strokeWidth={1.2}
              />
              <SvgText
                x={cx}
                y={35}
                fontSize={11.5}
                fontWeight="600"
                fill={colors.text}
                textAnchor="middle"
              >
                {p.label.length > 16 ? `${p.label.slice(0, 15)}…` : p.label}
              </SvgText>
            </G>
          );
        })}

        {/* Messages */}
        {diagram.messages.map((m, idx) => {
          const x1 = centerById.get(m.from);
          const x2 = centerById.get(m.to);
          if (x1 === undefined || x2 === undefined) return null;
          const label = m.text.length > 34 ? `${m.text.slice(0, 33)}…` : m.text;

          if (m.from === m.to) {
            const d = `M ${x1} ${m.y} H ${x1 + 36} V ${m.y + 18} H ${x1}`;
            return (
              <G key={`m-${idx}`}>
                <Path
                  d={d}
                  fill="none"
                  stroke={arrowColor}
                  strokeWidth={1.5}
                  strokeDasharray={m.dashed ? '4,3' : undefined}
                />
                <Polygon points={arrowHeadPoints(x1, m.y + 18, Math.PI, 6.5)} fill={arrowColor} />
                {label ? (
                  <SvgText x={x1 + 42} y={m.y + 12} fontSize={10.5} fill={colors.textMuted} textAnchor="start">
                    {label}
                  </SvgText>
                ) : null}
              </G>
            );
          }

          const dir = x2 > x1 ? 0 : Math.PI;
          return (
            <G key={`m-${idx}`}>
              <Line
                x1={x1}
                y1={m.y}
                x2={x2}
                y2={m.y}
                stroke={arrowColor}
                strokeWidth={1.5}
                strokeDasharray={m.dashed ? '5,3' : undefined}
              />
              <Polygon points={arrowHeadPoints(x2, m.y, dir, 6.5)} fill={arrowColor} />
              {label ? (
                <SvgText
                  x={(x1 + x2) / 2}
                  y={m.y - 6}
                  fontSize={10.5}
                  fill={colors.textMuted}
                  textAnchor="middle"
                >
                  {label}
                </SvgText>
              ) : null}
            </G>
          );
        })}
      </Svg>
    </ScrollView>
  );
}

function MermaidPieSvg({ diagram }: { diagram: MermaidPieDiagram }) {
  const { colors, dark } = useTheme();
  const total = diagram.slices.reduce((acc, s) => acc + s.value, 0);
  const size = 190;
  const cx = size / 2;
  const cy = size / 2;
  const r = 78;

  let angle = -Math.PI / 2;
  const arcs = diagram.slices.map((s, i) => {
    const sweep = total > 0 ? (s.value / total) * Math.PI * 2 : 0;
    const end = angle + sweep;
    const safeEnd = sweep >= Math.PI * 2 - 1e-6 ? end - 1e-4 : end;
    const large = safeEnd - angle > Math.PI ? 1 : 0;
    const x0 = cx + r * Math.cos(angle);
    const y0 = cy + r * Math.sin(angle);
    const x1 = cx + r * Math.cos(safeEnd);
    const y1 = cy + r * Math.sin(safeEnd);
    const d = `M ${cx} ${cy} L ${x0.toFixed(1)} ${y0.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)} Z`;
    const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
    const color = seriesColor(i, dark);
    angle = end;
    return { ...s, d, pct, color };
  });

  return (
    <View style={styles.pieWrap}>
      {diagram.title ? (
        <Text style={[styles.pieTitle, { color: colors.text }]}>{diagram.title}</Text>
      ) : null}
      <Svg width={size} height={size}>
        {arcs.map((a, i) => (
          <Path key={`mp-${i}`} d={a.d} fill={a.color} stroke={colors.raised} strokeWidth={1.5} />
        ))}
      </Svg>
      <View style={styles.pieLegend}>
        {arcs.map((a, i) => (
          <View key={`mpl-${i}`} style={styles.pieLegendRow}>
            <View style={[styles.pieDot, { backgroundColor: a.color }]} />
            <Text style={[styles.pieLegendLabel, { color: colors.text }]} numberOfLines={1}>
              {a.label}
            </Text>
            <Text style={[styles.pieLegendVal, { color: colors.textMuted }]}>
              {diagram.showData ? `${a.value} (${a.pct}%)` : `${a.pct}%`}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

export interface MermaidDiagramCardProps {
  source: string;
  isComplete?: boolean;
}

export const MermaidDiagramCard = React.memo(function MermaidDiagramCard({
  source,
  isComplete = true,
}: MermaidDiagramCardProps) {
  const { colors } = useTheme();
  const t = useT('chat');
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const kindLabel = useMemo(() => mermaidDiagramKind(source), [source]);
  const parsed = useMemo(() => parseMermaidDiagram(source), [source]);
  const canRenderVisual = parsed.kind !== 'unsupported';

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(source);
      void Haptics.selectionAsync().catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <View style={styles.headerLeft}>
          <GitBranch size={13.5} color={colors.textMuted} strokeWidth={1.75} />
          <Text style={[styles.kindText, { color: colors.text }]}>{kindLabel}</Text>
        </View>
        <View style={styles.headerActions}>
          {canRenderVisual ? (
            <Pressable
              onPress={() => setShowSource((v) => !v)}
              style={({ pressed }) => [styles.toolBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              hitSlop={6}
            >
              {showSource ? (
                <Eye size={13} color={colors.textMuted} strokeWidth={1.75} />
              ) : (
                <Code2 size={13} color={colors.textMuted} strokeWidth={1.75} />
              )}
              <Text style={[styles.toolBtnText, { color: colors.textMuted }]}>
                {showSource ? t('diagramShowVisual') : t('diagramViewSource')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => void handleCopy()}
            style={({ pressed }) => [styles.toolBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            hitSlop={6}
          >
            {copied ? (
              <Check size={13} color={colors.success} strokeWidth={2} />
            ) : (
              <Copy size={13} color={colors.textMuted} strokeWidth={1.75} />
            )}
            <Text style={[styles.toolBtnText, { color: copied ? colors.success : colors.textMuted }]}>
              {copied ? t('copied') : t('copy')}
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.body}>
        {!isComplete ? (
          <Text style={[styles.loadingText, { color: colors.textFaint }]}>{t('diagramLoading')}</Text>
        ) : showSource || !canRenderVisual ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text style={[styles.sourceCode, { color: colors.textMuted }]} selectable>
              {source}
            </Text>
          </ScrollView>
        ) : parsed.kind === 'pie' ? (
          <MermaidPieSvg diagram={parsed} />
        ) : parsed.kind === 'flowchart' ? (
          <FlowchartSvg diagram={parsed} />
        ) : (
          <SequenceSvg diagram={parsed} />
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    marginVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  kindText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  toolBtnText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  body: {
    padding: 12,
  },
  loadingText: {
    fontSize: 12.5,
  },
  sourceCode: {
    fontFamily: 'Menlo',
    fontSize: 12,
    lineHeight: 18,
  },
  pieWrap: {
    alignItems: 'center',
    gap: 10,
  },
  pieTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  pieLegend: {
    width: '100%',
    gap: 5,
  },
  pieLegendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  pieDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  pieLegendLabel: {
    flex: 1,
    fontSize: 12.5,
  },
  pieLegendVal: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
});
