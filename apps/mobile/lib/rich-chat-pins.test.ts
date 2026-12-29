import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE_ROOT = path.resolve(import.meta.dirname, '..');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, rel), 'utf8');
}

describe('Rich native chat UI regression & security pins', () => {
  it('never embeds WebView anywhere in components/chat or FrontierMessageRow', () => {
    const chatDir = path.join(MOBILE_ROOT, 'components', 'chat');
    const files = fs.readdirSync(chatDir).filter((f) => f.endsWith('.tsx'));
    assert.ok(files.length >= 6, 'expected all rich chat component modules');
    for (const file of files) {
      const src = fs.readFileSync(path.join(chatDir, file), 'utf8');
      assert.ok(!/react-native-webview|<WebView\b/.test(src), `${file} must stay 100% pure native (no WebView)`);
    }
    const rowSrc = readRel('components/FrontierMessageRow.tsx');
    assert.ok(!/react-native-webview|<WebView\b/.test(rowSrc));
  });

  it('gates in-chat staged confirmations behind confirmWithDevice', () => {
    const src = readRel('components/chat/InChatActionCards.tsx');
    assert.match(src, /confirmWithDevice\(/);
    assert.match(src, /inbox\.confirm\(/);
  });

  it('routes AudioFilePlayer through iOS loudspeaker (shouldRouteThroughEarpiece: false)', () => {
    const src = readRel('components/chat/ChatMediaViews.tsx');
    assert.match(src, /allowsRecording:\s*false/);
    assert.match(src, /playsInSilentMode:\s*true/);
    assert.match(src, /shouldRouteThroughEarpiece:\s*false/);
  });

  it('preserves SUPPORT_EMAIL in FrontierWorkspace and wires GmailDraftCard + InlineEmailDraftCard + Charts + Mermaid + StatCard', () => {
    const ws = readRel('components/FrontierWorkspace.tsx');
    assert.match(ws, /SUPPORT_EMAIL\s*=\s*'digby@digby\.ai'/);
    assert.match(ws, /ImessageDraftModal/);
    assert.match(ws, /CanvasViewerModal/);
    assert.match(ws, /ImageLightboxModal/);
    assert.match(ws, /InChatConfirmationCard/);
    assert.match(ws, /InChatOwnerQuestionCard/);
    assert.match(ws, /AskUserCard/);

    const row = readRel('components/FrontierMessageRow.tsx');
    assert.match(row, /GmailDraftCard/);
    assert.match(row, /InlineEmailDraftCard/);
    assert.match(row, /CanvasInlineCard/);
    assert.match(row, /NativeAssistantParts/);

    const parts = readRel('components/chat/StructuredPartsView.tsx');
    assert.match(parts, /MarkdownChartView/);
    assert.match(parts, /MermaidDiagramCard/);
    assert.match(parts, /MarkdownStatCardView/);
    assert.match(parts, /FileLinkCard/);
    assert.match(parts, /AudioFilePlayer/);
    assert.match(parts, /GeneratedVideoCard/);
    assert.match(parts, /AuthedMediaBlock/);
    assert.match(parts, /video:\s*renderVideo/);
  });

  it('hardens inline video, pinch-zoom lightbox token guard, audio status errors, and streaming chart hook order', () => {
    const media = readRel('components/chat/ChatMediaViews.tsx');
    // Inline video uses EnrichedMarkdownText <video> with context menu disabled so ?token= cannot leak
    assert.match(media, /<EnrichedMarkdownText[\s\S]*enableBlockContextMenu=\{false\}/);
    // Lightbox waits for Bearer token before mounting ExpoImage and enables pinch-to-zoom
    assert.match(media, /waitingForToken\s*=\s*needsAuth\s*&&\s*!token/);
    assert.match(media, /maximumZoomScale=\{4\}/);
    // AudioFilePlayer subscribes to playbackStatusUpdate and handles failed state
    assert.match(media, /addListener\('playbackStatusUpdate'/);
    assert.match(media, /status\.playbackState\s*===\s*'failed'/);

    // MarkdownChartView keeps all useMemo hooks before the early !parsed.ok return (streaming stability)
    const chart = readRel('components/chat/MarkdownChartView.tsx');
    const earlyReturnIdx = chart.indexOf('if (!parsed.ok');
    const layoutMemoIdx = chart.indexOf('computeChartLayout(');
    const tableMemoIdx = chart.indexOf('chartTableFromSpec(');
    assert.ok(earlyReturnIdx > 0 && layoutMemoIdx > 0 && tableMemoIdx > 0);
    assert.ok(layoutMemoIdx < earlyReturnIdx, 'computeChartLayout useMemo must precede !parsed.ok early return');
    assert.ok(tableMemoIdx < earlyReturnIdx, 'chartTableFromSpec useMemo must precede !parsed.ok early return');

    // Assistant & user rows do not wrap media players in an outer onLongPress Pressable
    const row = readRel('components/FrontierMessageRow.tsx');
    assert.ok(!/onLongPress=\{\(\) => onReport\(item\)\}/.test(row), 'outer row onLongPress steals media/scrub gestures');

    // TTS playback handles failed status so speakingKey cannot get stuck
    const voice = readRel('lib/use-voice.ts');
    assert.match(voice, /status\.playbackState\s*===\s*'failed'/);
  });
});
