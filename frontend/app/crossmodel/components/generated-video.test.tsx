// @vitest-environment jsdom
/**
 * Generated video preview overlay & thumb fallback tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useServerInsertedHTML: vi.fn(),
}));

const downloadGenerated = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/crossmodel', () => ({
  filesApi: {
    inlineGeneratedUrl: (id: string) => `/api/digby/generated-files/${id}/inline`,
    downloadGenerated,
  },
}));

import { GeneratedVideoOverlay, GeneratedVideoThumb } from './generated-video';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  downloadGenerated.mockReset();
  downloadGenerated.mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('GeneratedVideoOverlay', () => {
  it('falls back to a friendly message and Download link if video playback fails', async () => {
    await act(async () => {
      root.render(createElement(GeneratedVideoOverlay, { id: 'vid-1', filename: 'demo.mp4', onClose: () => {} }));
    });
    const video = host.querySelector('video')!;
    expect(video).toBeTruthy();
    expect(host.querySelector('[data-video-error]')).toBeNull();

    await act(async () => {
      video.dispatchEvent(new Event('error'));
    });

    const fallback = host.querySelector('[data-video-error]')!;
    expect(fallback).toBeTruthy();
    expect(fallback.textContent).toContain('This video could not be played in this browser.');
    expect(fallback.textContent).toContain('demo.mp4');
    const link = fallback.querySelector('a')!;
    expect(link.getAttribute('download')).toBe('demo.mp4');
    expect(link.textContent).toContain('Download video');

    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(downloadGenerated).toHaveBeenCalledWith('vid-1', 'demo.mp4');
  });

  it('renders localized French fallback copy under fr-CA', async () => {
    await act(async () => {
      root.render(
        createElement(
          LocaleProvider,
          { locale: 'fr-CA', messages: localeMessages('fr-CA') },
          createElement(GeneratedVideoOverlay, { id: 'vid-2', filename: 'clip.mp4', onClose: () => {} }),
        ),
      );
    });
    const video = host.querySelector('video')!;
    await act(async () => {
      video.dispatchEvent(new Event('error'));
    });
    const fallback = host.querySelector('[data-video-error]')!;
    expect(fallback.textContent).toContain('Impossible de lire cette vidéo dans ce navigateur.');
    expect(fallback.textContent).toContain('Télécharger la vidéo');
  });
});

describe('GeneratedVideoThumb', () => {
  it('replaces the video element with a fallback icon tile when metadata fails to load', async () => {
    await act(async () => {
      root.render(createElement(GeneratedVideoThumb, { id: 'vid-3', filename: 'thumb.mp4' }));
    });
    const video = host.querySelector('video')!;
    expect(video).toBeTruthy();
    await act(async () => {
      video.dispatchEvent(new Event('error'));
    });
    expect(host.querySelector('video')).toBeNull();
    expect(host.querySelector('[aria-label="thumb.mp4"]')).toBeTruthy();
  });
});
