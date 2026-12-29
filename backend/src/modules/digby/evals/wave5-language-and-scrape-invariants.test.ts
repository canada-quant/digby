/**
 * Turn-language follow-up consistency & subdomain-aware site-playbook invariants.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  default: { NODE_ENV: 'test', DATABASE_URL: 'postgresql://localhost:5432/test' },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {},
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), setEx: jest.fn(), del: jest.fn() },
}));

const mockUtilityChat = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: (...a: unknown[]) => mockUtilityChat(...a),
  UTILITY_MODEL_NAME: 'deepseek-flash',
  sanitizeStatusLine: (s: string) => s,
}));

const mockRunHelperCompletion = jest.fn();
jest.mock('../coding/helper-completion', () => ({
  __esModule: true,
  runHelperCompletion: (...a: unknown[]) => mockRunHelperCompletion(...a),
}));

import {
  resolveTurnReplyLocale,
  expectedFollowUpLanguage,
  followUpMatchesTurnLanguage,
  filterFollowUpsByTurnLanguage,
  isExplicitLanguageSwitchRequest,
} from '../chat-agent/reply-language';
import moonshotIntegration from '../integrations/moonshot.integration';
import { playbookFor, guidanceFor } from '../scrape-strategy';

describe('Turn-language follow-up invariant (reply-language.ts)', () => {
  it('resolves short/ambiguous prompts from the assistant reply before falling back to uiLocale', () => {
    expect(
      resolveTurnReplyLocale(
        'fr-CA',
        'TV height?',
        'Center the TV on your seated eye level, which for a normal couch is about 42 inches from the floor.',
      ),
    ).toBe('en-CA');
    expect(
      resolveTurnReplyLocale(
        null,
        'bonjour',
        "Bonjour ! Comment puis-je vous aider avec votre projet aujourd'hui ?",
      ),
    ).toBe('fr-CA');
  });

  it('drops French follow-up chips on English turns while preserving English chips and loanwords', () => {
    const tvCtx = {
      question: 'hey, whats the optimal height for the centerline of a tv, veiwd from a couch 6-8 ft away?',
      answer: 'Center the TV on your seated eye level, about 40–45 inches from floor to the middle of the screen.',
      uiLocale: null as null,
    };
    expect(expectedFollowUpLanguage(tvCtx)).toBe('en');
    expect(
      filterFollowUpsByTurnLanguage(
        [
          "Génère un schéma de montage à l'échelle avec les cotes pour mon canapé à 7 ft",
          "Calcule la taille d'écran idéale pour 7 ft selon mon canapé",
          'Draw a scaled wall-mount diagram for my 7 ft couch',
          'Review my résumé for clarity and impact',
        ],
        tvCtx,
      ),
    ).toEqual([
      'Draw a scaled wall-mount diagram for my 7 ft couch',
      'Review my résumé for clarity and impact',
    ]);
  });

  it('symmetrically drops English chips on French turns and non-Latin drift on Latin turns', () => {
    const frCtx = {
      question: "Quels sont mes droits de locataire au Québec lors d'une reprise de logement ?",
      answer: 'Au Québec, le propriétaire doit envoyer un avis écrit conforme au moins six mois avant la fin du bail.',
      uiLocale: 'fr-CA' as const,
    };
    expect(
      filterFollowUpsByTurnLanguage(
        [
          'Rédige une lettre de refus pour cet avis de reprise',
          'What are the best next steps for my lease?',
        ],
        frCtx,
      ),
    ).toEqual(['Rédige une lettre de refus pour cet avis de reprise']);

    const enCtx = {
      question: 'What is a tuffet?',
      answer: 'A tuffet is a small low stool or footstool.',
    };
    expect(followUpMatchesTurnLanguage('この説明をもっと詳しく教えてください', enCtx)).toBe(false);
    expect(followUpMatchesTurnLanguage('Show me examples of how tuffet is used in literature', enCtx)).toBe(true);
  });

  it('never strips cross-language chips when the user explicitly asked for a translation', () => {
    const ctx = {
      question: 'Translate this paragraph into French for me.',
      answer: 'Voici la traduction en français de votre paragraphe.',
    };
    expect(isExplicitLanguageSwitchRequest(ctx.question)).toBe(true);
    expect(
      filterFollowUpsByTurnLanguage(
        ['Rends cette traduction plus formelle', 'Make the French translation slightly shorter'],
        ctx,
      ),
    ).toHaveLength(2);
  });
});

describe('generateFollowUps language lock + profile-free retry', () => {
  beforeEach(() => {
    mockUtilityChat.mockReset();
    mockRunHelperCompletion.mockReset();
  });

  it('retries once without bilingual profile summary when the first pass drifts completely to French on an English turn', async () => {
    mockUtilityChat
      .mockResolvedValueOnce([
        "Génère un schéma de montage à l'échelle avec les cotes pour mon canapé à 7 ft",
        "Calcule la taille d'écran idéale pour 7 ft selon mon canapé",
      ].join('\n'))
      .mockResolvedValueOnce([
        'Draw a scaled wall-mount diagram for my 7 ft couch',
        'Calculate the ideal TV screen size for a 7 ft viewing distance',
      ].join('\n'));

    const chips = await moonshotIntegration.generateFollowUps(
      'hey, whats the optimal height for the centerline of a tv, veiwd from a couch 6-8 ft away?',
      'Center the TV on your seated eye level, about 42 inches off the floor.',
      undefined,
      { userSummary: 'User is a French-speaking resident of Quebec; language: français.' },
    );

    expect(mockUtilityChat).toHaveBeenCalledTimes(2);
    const firstPrompt = String(mockUtilityChat.mock.calls[0][0][0].content);
    const retryPrompt = String(mockUtilityChat.mock.calls[1][0][0].content);
    expect(firstPrompt).toContain('STRICT OUTPUT LANGUAGE: Write EVERY suggestion in English ONLY');
    expect(retryPrompt).not.toContain('User is a French-speaking');
    expect(retryPrompt).toContain('CRITICAL RETRY');
    expect(chips).toEqual([
      'Draw a scaled wall-mount diagram for my 7 ft couch',
      'Calculate the ideal TV screen size for a 7 ft viewing distance',
    ]);
  });

  it('Ghost mode retry stays strictly on self-hosted runHelperCompletion (zero utilityChat calls)', async () => {
    const ghostProvider = {
      label: 'local-selfhost (custom endpoint)',
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'local-model',
      apiKey: 'local-key',
    } as any;
    mockRunHelperCompletion
      .mockResolvedValueOnce({ text: 'Aide-moi à structurer la suite de mon projet\nPeux-tu me poser 3 questions' })
      .mockResolvedValueOnce({ text: 'Help me finish the rest of my sentence\nDraft a quick outline for my project' });

    const chips = await moonshotIntegration.generateGhostFollowUps(
      ghostProvider,
      'So I just want to.',
      'Looks like your message got cut off mid-sentence — go ahead and finish the thought.',
      { userSummary: 'French-speaking user in Montreal' },
    );

    expect(mockUtilityChat).not.toHaveBeenCalled();
    expect(mockRunHelperCompletion).toHaveBeenCalledTimes(2);
    expect(chips).toEqual([
      'Help me finish the rest of my sentence',
      'Draft a quick outline for my project',
    ]);
  });
});

describe('Subdomain-aware scrape-strategy playbook', () => {
  it('matches regional and mobile subdomains (ca.linkedin.com, m.tiktok.com, mobile.x.com, m.facebook.com, old.reddit.com)', () => {
    for (const url of [
      'https://ca.linkedin.com/in/jane-doe',
      'https://uk.linkedin.com/company/acme',
      'https://m.linkedin.com/in/jane-doe',
      'https://mobile.x.com/example',
      'https://m.facebook.com/example',
      'https://m.instagram.com/example',
    ]) {
      const g = String(guidanceFor(url));
      expect([url, g.includes('login-walled')]).toEqual([url, true]);
      expect([url, g.includes('browser_task')]).toEqual([url, true]);
    }
    expect(String(guidanceFor('https://ca.linkedin.com/in/jane-doe'))).toContain('target:"in_app"');
    expect(guidanceFor('https://m.tiktok.com/v/123')).toContain('browser_task');
    expect(guidanceFor('https://old.reddit.com/r/MachineLearning/')).toContain('own reddit reader');
    expect(playbookFor('https://google.com/search?q=test')).toBeNull();
    expect(playbookFor('https://notlinkedin.com/in/foo')).toBeNull();
  });
});
