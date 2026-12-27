jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockStoreGet = jest.fn();
jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
}));
jest.mock('./procedural-learnings.service', () => ({
  __esModule: true,
  loadActiveProceduralBlock: jest.fn(async () => ''),
}));
jest.mock('./writing-style-calibration', () => ({
  __esModule: true,
  clearWritingStyleCache: jest.fn(),
  loadWritingStyleBlockForChat: jest.fn(async () => ''),
}));

import {
  buildUnifiedChatBridgeBlock,
  loadCodingUserPreferencesForChat,
  clearUnifiedBridgeCache,
} from './unified-context-bridge';

describe('unified-context-bridge — personal User Space coding prefs & isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearUnifiedBridgeCache();
    mockStoreGet.mockResolvedValue({
      preferences: ['Prefer strict TypeScript and concise diffs'],
      notes: ['No specific tooling; latest exchange involved casual messaging.'],
    });
  });

  it('loads filtered personal workflow preferences on User Space chats when allowPersonalCodingPrefs is true', async () => {
    const block = await buildUnifiedChatBridgeBlock({
      userId: 'u-1',
      projectId: 'workspace-hidden',
      projectMemoryIsolated: true,
      allowPersonalCodingPrefs: true,
      query: 'Prepare our release checklist',
    });
    expect(block).toContain('Prefer strict TypeScript and concise diffs');
    expect(block).not.toContain('casual messaging');
  });

  it('keeps isolated turns clean by default when allowPersonalCodingPrefs is omitted', async () => {
    const block = await loadCodingUserPreferencesForChat('u-1', {
      isolated: true,
      query: 'How do I boil pasta?',
    });
    expect(block).toBe('');
  });

  it('strictly blocks sharedRestricted chats even when allowPersonalCodingPrefs is true', async () => {
    const block = await buildUnifiedChatBridgeBlock({
      userId: 'u-1',
      projectId: 'workspace-hidden',
      projectMemoryIsolated: true,
      sharedRestricted: true,
      allowPersonalCodingPrefs: true,
      query: 'Prepare our release checklist',
    });
    expect(block).toBe('');
  });
});
