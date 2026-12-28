/**
 * MarkdownChartView — 100% pure-native interactive SVG chart renderer for
 * ```chart fenced blocks in Digby mobile chat (bar, line, area, scatter, pie,
 * donut, multi-series, tap-to-inspect value pill, legend, collapsible data table).
 */

import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Circle, G, Line, Path, Rect, Text as SvgText } from 'react-native-svg';
import * as Haptics from 'expo-haptics';
import { BarChart3, ChevronDown, ChevronRight } from 'lucide-react-native';
import {
  chartTableFromSpec,
  formatChartValue,
  parseChartSpec,
  type ChartTable,
} from '../../lib/chart-spec';
import { computeChartLayout, seriesColor } from '../../lib/chart-layout';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

interface SelectedDatum {
  key: string;
  label: string;
  seriesName?: string;
  valueText: string;
  color: string;
}

function DataTableView({ table }: { table: ChartTable }) {
  const { colors } = useTheme();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tableScroll}>
      <View style={[styles.tableWrap, { borderColor: colors.border }]}>
        <View style={[styles.tableRow, styles.tableHeaderRow, { backgroundColor: colors.surfaceAlt, borderBottomColor: colors.border }]}>
          {table.columns.map((col, i) => (
            <Text
              key={`h-${i}`}
              style={[
                styles.tableCell,
                styles.tableHeaderText,
                i > 0 && styles.tableNumCell,
                { color: colors.textMuted },
              ]}
              numberOfLines={1}
            >
              {col}
            </Text>
          ))}
        </View>
        {table.rows.map((row, ri) => (
          <View
            key={`r-${ri}`}
            style={[
              styles.tableRow,
              {
                backgroundColor: ri % 2 === 0 ? colors.bg : colors.bg2,
                borderBottomColor: colors.border,
              },
              ri === table.rows.length - 1 && styles.tableLastRow,
            ]}
          >
            {row.map((cell, ci) => (
              <Text
                key={`c-${ri}-${ci}`}
                style={[
                  styles.tableCell,
                  ci > 0 && styles.tableNumCell,
                  { color: ci === 0 ? colors.text : colors.textMuted },
                ]}
                numberOfLines={2}
              >
                {String(cell)}
              </Text>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

export interface MarkdownChartViewProps {
  source: string;
  isComplete?: boolean;
}

export const MarkdownChartView = React.memo(function MarkdownChartView({
  source,
  isComplete = true,
}: MarkdownChartViewProps) {
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const [measuredWidth, setMeasuredWidth] = useState(320);
  const [selected, setSelected] = useState<SelectedDatum | null>(null);
  const [tableOpen, setTableOpen] = useState(false);

  const parsed = useMemo(() => parseChartSpec(source), [source]);
  const chartWidth = Math.max(240, measuredWidth - 24);
  const layout = useMemo(
    () => (parsed.ok ? computeChartLayout(parsed.spec, chartWidth, dark) : null),
    [parsed, chartWidth, dark]
  );
  const table = useMemo(
    () => (parsed.ok ? chartTableFromSpec(parsed.spec) : null),
    [parsed]
  );

  const handleLayout = (ev: LayoutChangeEvent) => {
    const w = Math.floor(ev.nativeEvent.layout.width);
    if (w >= 200 && Math.abs(w - measuredWidth) > 4) {
      setMeasuredWidth(w);
    }
  };

  if (!parsed.ok || !layout || !table) {
    if (!parsed.ok && parsed.table) {
      return (
        <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <View style={styles.headerRow}>
            <BarChart3 size={14} color={colors.textMuted} strokeWidth={1.75} />
            <Text style={[styles.title, { color: colors.text }]} numberOfLines={2}>
              {parsed.table.title || t('chartTitle')}
            </Text>
          </View>
          <DataTableView table={parsed.table} />
        </View>
      );
    }
    if (!isComplete) {
      return (
        <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <View style={styles.headerRow}>
            <BarChart3 size={14} color={colors.textFaint} strokeWidth={1.75} />
            <Text style={[styles.mutedNote, { color: colors.textFaint }]}>{t('chartLoading')}</Text>
          </View>
        </View>
      );
    }
    return (
      <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
        <Text style={[styles.mutedNote, { color: colors.textMuted }]}>
          {t('chartUnavailable')}: {!parsed.ok ? parsed.reason : ''}
        </Text>
        <Text style={[styles.rawCode, { color: colors.textFaint, backgroundColor: colors.bg2 }]} selectable>
          {source}
        </Text>
      </View>
    );
  }

  const { spec } = parsed;

  const pickDatum = (datum: SelectedDatum) => {
    void Haptics.selectionAsync().catch(() => {});
    setSelected((prev) => (prev?.key === datum.key ? null : datum));
  };

  const xTickStep =
    layout.xTicks.length > 10 ? Math.ceil(layout.xTicks.length / 8) : 1;

  const isPie = spec.type === 'pie' || spec.type === 'donut';
  const gridColor = dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.08)';
  const axisColor = dark ? 'rgba(255,255,255,0.22)' : 'rgba(0,0,0,0.18)';
  const labelColor = colors.textFaint;

  return (
    <View
      onLayout={handleLayout}
      style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}
    >
      <View style={styles.headerRow}>
        <BarChart3 size={14} color={colors.textMuted} strokeWidth={1.75} />
        <Text style={[styles.title, { color: colors.text }]} numberOfLines={2}>
          {spec.title || t('chartTitle')}
        </Text>
      </View>

      {selected ? (
        <View style={[styles.callout, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
          <View style={[styles.calloutDot, { backgroundColor: selected.color }]} />
          <Text style={[styles.calloutLabel, { color: colors.text }]} numberOfLines={1}>
            {selected.label}
            {selected.seriesName && spec.series.length > 1 ? ` · ${selected.seriesName}` : ''}
          </Text>
          <Text style={[styles.calloutVal, { color: colors.text }]}>{selected.valueText}</Text>
        </View>
      ) : (
        <Text style={[styles.tapHint, { color: colors.textFaint }]}>{t('chartTapInspect')}</Text>
      )}

      {!layout.empty ? (
        <Svg width={layout.width} height={layout.height}>
          {!isPie ? (
            <G>
              {/* Horizontal grid lines + Y ticks */}
              {layout.yTicks.map((tick, ti) => (
                <G key={`yt-${ti}`}>
                  <Line
                    x1={layout.plot.left}
                    y1={tick.y}
                    x2={layout.plot.left + layout.plot.width}
                    y2={tick.y}
                    stroke={gridColor}
                    strokeWidth={1}
                  />
                  <SvgText
                    x={layout.plot.left - 7}
                    y={tick.y + 3.5}
                    fontSize={10}
                    fill={labelColor}
                    textAnchor="end"
                  >
                    {formatChartValue(tick.value, spec.unit)}
                  </SvgText>
                </G>
              ))}

              {/* Plot baseline */}
              <Line
                x1={layout.plot.left}
                y1={layout.plot.top + layout.plot.height}
                x2={layout.plot.left + layout.plot.width}
                y2={layout.plot.top + layout.plot.height}
                stroke={axisColor}
                strokeWidth={1}
              />

              {/* X labels */}
              {layout.xTicks.map((tick, ti) => {
                if (ti % xTickStep !== 0 && ti !== layout.xTicks.length - 1) return null;
                const yPos = layout.plot.top + layout.plot.height + (layout.rotateXLabels ? 12 : 16);
                const truncated = tick.label.length > 11 ? `${tick.label.slice(0, 10)}…` : tick.label;
                return (
                  <SvgText
                    key={`xt-${ti}`}
                    x={tick.x}
                    y={yPos}
                    fontSize={10}
                    fill={labelColor}
                    textAnchor={layout.rotateXLabels ? 'end' : 'middle'}
                    transform={
                      layout.rotateXLabels ? `rotate(-38 ${tick.x} ${yPos})` : undefined
                    }
                  >
                    {truncated}
                  </SvgText>
                );
              })}

              {/* Optional X axis label */}
              {spec.xLabel ? (
                <SvgText
                  x={layout.plot.left + layout.plot.width / 2}
                  y={layout.height - 4}
                  fontSize={10.5}
                  fontWeight="500"
                  fill={colors.textMuted}
                  textAnchor="middle"
                >
                  {spec.xLabel}
                </SvgText>
              ) : null}

              {/* Bars */}
              {layout.bars.map((bar) => {
                const color = seriesColor(bar.seriesIndex, dark);
                const key = `b-${bar.seriesIndex}-${bar.pointIndex}`;
                const active = selected?.key === key;
                return (
                  <Rect
                    key={key}
                    x={bar.x}
                    y={bar.y}
                    width={bar.width}
                    height={bar.height}
                    rx={Math.min(4, bar.width / 3)}
                    fill={color}
                    fillOpacity={selected && !active ? 0.52 : 0.92}
                    stroke={active ? colors.text : 'none'}
                    strokeWidth={active ? 1.5 : 0}
                    onPress={() =>
                      pickDatum({
                        key,
                        label: bar.label,
                        seriesName: bar.seriesName,
                        valueText: formatChartValue(bar.value, spec.unit),
                        color,
                      })
                    }
                  />
                );
              })}

              {/* Area fills & line strokes */}
              {layout.lines.map((line) => {
                const color = seriesColor(line.seriesIndex, dark);
                return (
                  <G key={`ln-${line.seriesIndex}`}>
                    {spec.type === 'area' ? (
                      <Path d={line.area} fill={color} fillOpacity={dark ? 0.22 : 0.16} />
                    ) : null}
                    <Path
                      d={line.line}
                      fill="none"
                      stroke={color}
                      strokeWidth={2.25}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </G>
                );
              })}

              {/* Interactive points for line / area / scatter */}
              {layout.points.map((pt, pi) => {
                const color = seriesColor(pt.seriesIndex, dark);
                const key = `pt-${pt.seriesIndex}-${pi}`;
                const active = selected?.key === key;
                return (
                  <G key={key}>
                    <Circle
                      cx={pt.x}
                      cy={pt.y}
                      r={active ? 5.5 : spec.type === 'scatter' ? 4.5 : 3.2}
                      fill={color}
                      stroke={active ? colors.text : colors.raised}
                      strokeWidth={active ? 2 : 1.25}
                    />
                    {/* Larger invisible touch target */}
                    <Circle
                      cx={pt.x}
                      cy={pt.y}
                      r={14}
                      fill="transparent"
                      onPress={() =>
                        pickDatum({
                          key,
                          label: pt.label,
                          seriesName: pt.seriesName,
                          valueText: formatChartValue(pt.value, spec.unit),
                          color,
                        })
                      }
                    />
                  </G>
                );
              })}
            </G>
          ) : (
            <G>
              {/* Pie / Donut slices */}
              {layout.slices.map((slice) => {
                const key = `sl-${slice.index}`;
                const active = selected?.key === key;
                const pctLabel = `${Math.round(slice.pct * 100)}%`;
                return (
                  <G key={key}>
                    <Path
                      d={slice.path}
                      fill={slice.color}
                      fillOpacity={selected && !active ? 0.5 : 0.94}
                      stroke={active ? colors.text : colors.raised}
                      strokeWidth={active ? 2 : 1.5}
                      onPress={() =>
                        pickDatum({
                          key,
                          label: slice.label,
                          valueText: `${formatChartValue(slice.value, spec.unit)} (${pctLabel})`,
                          color: slice.color,
                        })
                      }
                    />
                    {slice.pct >= 0.08 ? (
                      <SvgText
                        x={slice.cx}
                        y={slice.cy + 3.5}
                        fontSize={10.5}
                        fontWeight="600"
                        fill="#FFFFFF"
                        textAnchor="middle"
                      >
                        {pctLabel}
                      </SvgText>
                    ) : null}
                  </G>
                );
              })}
              {spec.type === 'donut' && selected ? (
                <G>
                  <SvgText
                    x={layout.width / 2}
                    y={layout.height / 2 - 2}
                    fontSize={12}
                    fontWeight="700"
                    fill={colors.text}
                    textAnchor="middle"
                  >
                    {selected.valueText.split(' ')[0]}
                  </SvgText>
                  <SvgText
                    x={layout.width / 2}
                    y={layout.height / 2 + 13}
                    fontSize={10}
                    fill={colors.textMuted}
                    textAnchor="middle"
                  >
                    {selected.label.length > 14 ? `${selected.label.slice(0, 13)}…` : selected.label}
                  </SvgText>
                </G>
              ) : null}
            </G>
          )}
        </Svg>
      ) : null}

      {/* Legend (multi-series or pie/donut) */}
      {layout.legend.length > 0 ? (
        <View style={styles.legendRow}>
          {layout.legend.map((entry) => {
            const color = seriesColor(entry.index, dark);
            return (
              <View key={`lg-${entry.index}-${entry.name}`} style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: color }]} />
                <Text style={[styles.legendText, { color: colors.textMuted }]} numberOfLines={1}>
                  {entry.name}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Collapsible data table */}
      <Pressable
        onPress={() => setTableOpen((v) => !v)}
        style={[styles.tableToggle, { borderTopColor: colors.border }]}
        accessibilityRole="button"
        accessibilityState={{ expanded: tableOpen }}
      >
        {tableOpen ? (
          <ChevronDown size={13.5} color={colors.textFaint} strokeWidth={2} />
        ) : (
          <ChevronRight size={13.5} color={colors.textFaint} strokeWidth={2} />
        )}
        <Text style={[styles.tableToggleText, { color: colors.textMuted }]}>
          {tableOpen ? t('chartHideTable') : t('chartViewTable')}
        </Text>
      </Pressable>

      {tableOpen ? <DataTableView table={table} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    marginVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '600',
  },
  tapHint: {
    fontSize: 11,
  },
  callout: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  calloutDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  calloutLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: '500',
  },
  calloutVal: {
    fontSize: 12.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  legendRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    paddingTop: 2,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: '48%',
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendText: {
    fontSize: 11.5,
    flexShrink: 1,
  },
  tableToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  tableToggleText: {
    fontSize: 12,
    fontWeight: '500',
  },
  tableScroll: {
    marginTop: 2,
  },
  tableWrap: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    overflow: 'hidden',
    minWidth: '100%',
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tableLastRow: {
    borderBottomWidth: 0,
  },
  tableHeaderRow: {
    paddingVertical: 1,
  },
  tableCell: {
    minWidth: 88,
    flex: 1,
    paddingHorizontal: 9,
    paddingVertical: 6,
    fontSize: 12,
  },
  tableHeaderText: {
    fontWeight: '600',
  },
  tableNumCell: {
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  mutedNote: {
    fontSize: 12.5,
  },
  rawCode: {
    fontFamily: 'Menlo',
    fontSize: 11.5,
    padding: 8,
    borderRadius: 8,
  },
});
