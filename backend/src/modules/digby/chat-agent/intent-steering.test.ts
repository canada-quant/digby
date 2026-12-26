import { buildIntentSteering } from './intent-steering';

describe('buildIntentSteering — zero-latency intent posture & ambiguity judgment', () => {
  it('returns empty volatilityBlock for trivial acks and greetings (en-CA and fr-CA)', () => {
    for (const msg of ['thanks!', 'ok', 'Merci beaucoup!', 'Hi', 'Sounds good']) {
      const r = buildIntentSteering({
        message: msg,
        hasAttachments: false,
        hasProject: false,
        historyTurns: 1,
      });
      expect(r.posture).toBe('conversational');
      expect(r.ambiguityScore).toBe(0);
      expect(r.volatilityBlock).toBe('');
    }
  });

  it('selects clarify_first on genuinely underspecified high-leverage creation/planning requests', () => {
    const poster = buildIntentSteering({
      message: 'Design an event poster for our launch next month',
      hasAttachments: false,
      hasProject: false,
      historyTurns: 0,
    });
    expect(poster.posture).toBe('clarify_first');
    expect(poster.ambiguityScore).toBeGreaterThanOrEqual(0.62);
    expect(poster.volatilityBlock).toContain('ask_user');
    expect(poster.volatilityBlock.length).toBeLessThanOrEqual(420);

    const french = buildIntentSteering({
      message: 'Planifie notre campagne de lancement pour le trimestre prochain',
      hasAttachments: false,
      hasProject: true,
      projectName: 'Growth Ops',
      historyTurns: 0,
      locale: 'fr-CA',
    });
    expect(french.posture).toBe('clarify_first');
    expect(french.volatilityBlock).toContain('fr-CA');
    expect(french.volatilityBlock).toContain('Growth Ops');
    expect(french.volatilityBlock.length).toBeLessThanOrEqual(420);
  });

  it('selects direct_execute on clear low-risk factual, conversion, or well-specified requests', () => {
    const clear = buildIntentSteering({
      message: 'Convert 42 km to miles and list 3 scenic cycling routes near Victoria, BC',
      hasAttachments: false,
      hasProject: false,
      historyTurns: 0,
    });
    expect(clear.posture).toBe('direct_execute');
    expect(clear.ambiguityScore).toBeLessThan(0.62);
    expect(clear.volatilityBlock).toContain('zero unnecessary clarifying questions');

    const wellSpecified = buildIntentSteering({
      message:
        'Design an event poster:\n- Title: Spring Robotics Demo\n- Date: 2026-05-14 18:00\n- Size: 1080 px square\n- Palette: dark slate and amber',
      hasAttachments: true,
      hasProject: false,
      historyTurns: 0,
    });
    expect(wellSpecified.posture).toBe('direct_execute');

    const userOverride = buildIntentSteering({
      message: 'Design a launch poster, just do it and use your best judgment without questions',
      hasAttachments: false,
      hasProject: false,
      historyTurns: 0,
    });
    expect(userOverride.posture).toBe('direct_execute');
  });

  it('selects research_then_act on comparative, current-event, or high-contested queries', () => {
    const r = buildIntentSteering({
      message: 'Compare the latest sovereign inference pricing across Canadian cloud hosts',
      hasAttachments: false,
      hasProject: true,
      projectName: 'Infra Planning',
      historyTurns: 0,
      turnPlanCls: { contested: 0.7, multiStep: 0.6 },
    });
    expect(r.posture).toBe('research_then_act');
    expect(r.volatilityBlock).toContain('Infra Planning');
    expect(r.volatilityBlock.length).toBeLessThanOrEqual(420);
  });

  it('never misclassifies clear lookups or bare deliverable nouns as clarify_first', () => {
    const clearLookups = [
      'What is the event loop in Node.js?',
      'When is the next Apple event?',
      'What app opens .heic files?',
      'How does a website work?',
      'Explain what a landing page is',
      'Summarize the marketing campaign',
      'Explain how to create a landing page',
      'The marketing campaign roadmap',
    ];
    for (const msg of clearLookups) {
      const r = buildIntentSteering({
        message: msg,
        hasAttachments: false,
        hasProject: false,
        historyTurns: 0,
      });
      expect(r.posture).not.toBe('clarify_first');
      expect(r.ambiguityScore).toBeLessThan(0.62);
    }
  });

  it('strips embedded NUL bytes from message and projectName', () => {
    const r = buildIntentSteering({
      message: 'Plan our\u0000 launch campaign',
      hasAttachments: false,
      hasProject: true,
      projectName: 'Growth\u0000Ops',
      historyTurns: 0,
    });
    expect(r.volatilityBlock).not.toContain('\u0000');
    expect(r.inferredGoal).not.toContain('\u0000');
  });
});
