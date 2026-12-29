/** Tappable-link text component built on lib/link-text's pure splitter. */
import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { splitLinkSegments, type LinkSegment } from './link-text';
import { openExternalLink } from './external-links';

/** Collapse runs of text segments so a link never splits a sentence into extra nodes. */
function groupSegments(segments: LinkSegment[]): LinkSegment[] {
  const out: LinkSegment[] = [];
  for (const seg of segments) {
    const prev = out[out.length - 1];
    if (seg.type === 'text' && prev && prev.type === 'text') prev.text += seg.text;
    else out.push({ ...seg });
  }
  return out;
}

export function LinkifiedText({
  text,
  style,
  linkStyle,
}: {
  text: string;
  style?: React.ComponentProps<typeof Text>['style'];
  linkStyle?: React.ComponentProps<typeof Text>['style'];
}) {
  const [pressedIndex, setPressedIndex] = React.useState<number | null>(null);
  const segments = React.useMemo(() => groupSegments(splitLinkSegments(text)), [text]);
  if (segments.length === 0) return <Text style={style}>{text}</Text>;
  // Everything stays inside ONE wrapping <Text> so the sentence flows inline.
  // Each link is a NESTED <Text onPress>: pure text layout, no embedded native
  // view, so there is no 44pt line-height / zero-size risk inside the sentence.
  // A nested Text has no large hit area of its own and React Native's <Text>
  // does not accept hitSlop, so the touch target is the link's own text box;
  // long URLs stay easy to hit, and the onPressIn/onPressOut opacity gives
  // the same pressed feedback a wrapper component would provide.
  return (
    <Text style={style}>
      {segments.map((seg, i) =>
        seg.type === 'link' ? (
          <Text
            key={`${i}:${seg.url}`}
            accessibilityRole="link"
            accessibilityLabel={seg.text}
            onPress={() => void openExternalLink(seg.url)}
            onPressIn={() => setPressedIndex(i)}
            onPressOut={() => setPressedIndex(null)}
            style={[style, styles.linkText, linkStyle, pressedIndex === i && styles.pressed]}
          >
            {seg.text}
          </Text>
        ) : (
          seg.text
        )
      )}
    </Text>
  );
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.6 },
  linkText: { textDecorationLine: 'underline' },
});
