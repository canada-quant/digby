import { describe, expect, it } from 'vitest';
import {
  buildEndpointModelsPayload,
  buildOptionalEnvSnippet,
  classifyDiscoveredModel,
  computeAutoSeatPlan,
  getSetupPreset,
  inferModelFamily,
  reconcileSeatPlanWithEndpointModels,
  rewriteSeatPlanEndpointLabel,
  SETUP_PRESETS,
  shouldAutoLaunchSetupWizard,
  shouldShowClaimFirstAdminPrompt,
  shouldShowFirstRunSetupBanner,
  slugifyEndpointLabel,
  WIZARD_STEPS,
} from './setup-wizard';
import type { InstanceSetup } from './api/digby';

describe('setup-wizard pure engine', () => {
  it('ships 5 distinct deployment presets and 6 ordered wizard steps', () => {
    expect(SETUP_PRESETS.map((p) => p.id)).toEqual([
      'local_ollama',
      'selfhost_cluster',
      'sovereign_cql',
      'cloud_frontier',
      'hybrid_custom',
    ]);
    expect(WIZARD_STEPS.map((s) => s.id)).toEqual([
      'preset',
      'models',
      'seats',
      'capabilities',
      'provision',
      'complete',
    ]);
    expect(getSetupPreset('sovereign_cql').defaultBaseUrl).toBe('https://api.cql.ca/v1');
  });

  it('normalises arbitrary endpoint labels into valid backend slugs', () => {
    expect(slugifyEndpointLabel('My GPU Cluster!!')).toBe('my-gpu-cluster');
    expect(slugifyEndpointLabel('   ---   ', 'fallback-ep')).toBe('fallback-ep');
    expect(slugifyEndpointLabel('a'.repeat(45)).length).toBeLessThanOrEqual(32);
  });

  it('classifies chat, vision, embeddings, rerank, asr, tts, and decision models accurately', () => {
    expect(classifyDiscoveredModel('Digby-Dart-1')).toMatchObject({ kind: 'chat', vision: true, family: 'digby' });
    expect(classifyDiscoveredModel('Muse-Glimmer-1.5-30B')).toMatchObject({ kind: 'chat', vision: true, family: 'glimmer' });
    expect(classifyDiscoveredModel('Qwen3-Embedding-8B')).toMatchObject({ kind: 'embeddings', matryoshka: true });
    expect(classifyDiscoveredModel('Qwen3-Reranker-8B')).toMatchObject({ kind: 'rerank' });
    expect(classifyDiscoveredModel('Qwen/Qwen3-ASR-1.7B')).toMatchObject({ kind: 'asr' });
    expect(classifyDiscoveredModel('gradium/phonon-31m-en-tts')).toMatchObject({ kind: 'tts' });
    expect(classifyDiscoveredModel('lab-laya')).toMatchObject({ kind: 'decision' });
    expect(inferModelFamily('DeepSeek-V4.1-Flash-1214')).toBe('deepseek');
  });

  it('auto-maps a full multi-model cluster with distinct Lead vs Checker/Reviewer families', () => {
    const models = buildEndpointModelsPayload([
      'DeepSeek-V4.1-Flash-1214',
      'Muse-Glimmer-1.5-30B',
      'Digby-Dart-1',
      'Qwen3.5-4B-utility',
      'Qwen3-Embedding-8B',
      'Qwen3-Reranker-8B',
      'Qwen3-ASR-1.7B',
      'phonon-tts',
      'lab-laya',
    ]);
    const plan = computeAutoSeatPlan('lab-gateway', models);

    expect(plan.roles.chat_orchestrator).toBe('lab-gateway:DeepSeek-V4.1-Flash-1214');
    expect(plan.roles.coding_default).toBe('lab-gateway:DeepSeek-V4.1-Flash-1214');
    // Distinct family chosen for independent Checker & Code Reviewer
    expect(plan.roles.double_checker).not.toBe(plan.roles.chat_orchestrator);
    expect(plan.roles.coding_reviewer).toBe(plan.roles.double_checker);
    expect(plan.checkerPool.length).toBeGreaterThanOrEqual(1);
    expect(plan.checkerPool).not.toContain(plan.roles.chat_orchestrator);
    // Utility/quick mapped to fast models
    expect(plan.roles.utility).toBe('lab-gateway:Qwen3.5-4B-utility');
    // Specialized multimodal & audio seats wired automatically
    expect(plan.roles.vision_describe).toBe('lab-gateway:Digby-Dart-1');
    expect(plan.roles.grounding).toBe('lab-gateway:Digby-Dart-1');
    expect(plan.roles.embeddings).toBe('lab-gateway:Qwen3-Embedding-8B');
    expect(plan.roles.rerank).toBe('lab-gateway:Qwen3-Reranker-8B');
    expect(plan.roles.asr).toBe('lab-gateway:Qwen3-ASR-1.7B');
    expect(plan.roles.tts).toBe('lab-gateway:phonon-tts');
    expect(plan.roles.decision).toBe('lab-gateway:lab-laya');
  });

  it('gracefully wires a single-model local Ollama install across all chat and coding seats', () => {
    const models = buildEndpointModelsPayload(['llama3.3:70b']);
    const plan = computeAutoSeatPlan('ollama', models);
    expect(plan.roles.chat_orchestrator).toBe('ollama:llama3.3:70b');
    expect(plan.roles.coding_default).toBe('ollama:llama3.3:70b');
    expect(plan.roles.chat_quick).toBe('ollama:llama3.3:70b');
    expect(plan.roles.utility).toBe('ollama:llama3.3:70b');
    expect(plan.roles.embeddings).toBeUndefined();
  });

  it('generates clean placeholder .env snippets with exact callback URLs and zero real secrets', () => {
    expect(buildOptionalEnvSnippet([], 'https://digby.acme.ca')).toBe('');
    const snippet = buildOptionalEnvSnippet(['google', 'telegram', 'tls_domain'], 'https://digby.acme.ca/');
    expect(snippet).toContain('https://digby.acme.ca/api/digby/google/callback');
    expect(snippet).toContain('GOOGLE_CLIENT_ID=<your-google-client-id>');
    expect(snippet).toContain('https://digby.acme.ca/api/digby/telegram/webhook');
    expect(snippet).toContain('SELFHOST_PUBLIC_URL=https://digby.acme.ca');
    expect(snippet).toContain('COOKIE_SECURE=true');
  });

  it('shows the first-run home setup banner only to self-hosted admins with missing required features', () => {
    const base: InstanceSetup = {
      instance: { kind: 'selfhost', selfHosted: true, publicUrl: 'http://localhost:8080', cookieSecure: false, nodeEnv: 'production' },
      summary: { ready: 2, total: 10, missingRequired: ['lead_seat'] },
      features: [],
      viewer: { admin: true },
    };
    expect(shouldShowFirstRunSetupBanner(base, false)).toBe(true);
    expect(shouldShowFirstRunSetupBanner(base, true)).toBe(false);
    expect(shouldShowFirstRunSetupBanner({ ...base, viewer: { admin: false } }, false)).toBe(false);
    expect(shouldShowFirstRunSetupBanner({ ...base, instance: { ...base.instance, selfHosted: false } }, false)).toBe(false);
    expect(shouldShowFirstRunSetupBanner({ ...base, summary: { ready: 10, total: 10, missingRequired: [] } }, false)).toBe(false);
  });

  it('shows the first-admin claim banner and auto-launches /setup when 0 admins exist on self-host', () => {
    const unclaimed: InstanceSetup = {
      instance: { kind: 'selfhost', selfHosted: true, publicUrl: 'http://localhost:8080', cookieSecure: false, nodeEnv: 'production' },
      summary: { ready: 2, total: 10, missingRequired: ['lead_seat'] },
      features: [],
      bootstrap: { hasAdmin: false, canClaimWithCode: true, mode: 'off', lite: false },
      viewer: { admin: false },
    };
    expect(shouldShowClaimFirstAdminPrompt(unclaimed, false)).toBe(true);
    expect(shouldShowClaimFirstAdminPrompt(unclaimed, true)).toBe(false);
    expect(shouldShowClaimFirstAdminPrompt({ ...unclaimed, bootstrap: { ...unclaimed.bootstrap!, hasAdmin: true } }, false)).toBe(false);
    expect(shouldShowClaimFirstAdminPrompt({ ...unclaimed, viewer: { admin: true } }, false)).toBe(false);

    expect(shouldAutoLaunchSetupWizard(unclaimed)).toBe(true);
    expect(shouldAutoLaunchSetupWizard({ ...unclaimed, bootstrap: { ...unclaimed.bootstrap!, hasAdmin: true } })).toBe(false);
    expect(shouldAutoLaunchSetupWizard({ ...unclaimed, viewer: { admin: true } })).toBe(true);
    expect(shouldAutoLaunchSetupWizard({ ...unclaimed, viewer: { admin: true }, summary: { ready: 10, total: 10, missingRequired: [] } })).toBe(false);
    expect(shouldAutoLaunchSetupWizard({ ...unclaimed, instance: { ...unclaimed.instance, selfHosted: false } })).toBe(false);
  });

  it('reconciles vision seats cleanly when live capability detection flips vision to false', () => {
    const preModels = buildEndpointModelsPayload(['Muse-Glimmer-1.5-30B-Derisked', 'DeepSeek-V4.1-Flash']);
    const plan = computeAutoSeatPlan('blackfrost4', preModels);
    expect(plan.roles.vision_describe).toBe('blackfrost4:Muse-Glimmer-1.5-30B-Derisked');

    // Case 1: detect() marks BOTH models vision:false -> drops optional vision seats cleanly
    const reconciledNoVision = reconcileSeatPlanWithEndpointModels({
      endpointLabel: 'blackfrost4',
      models: [
        { id: 'Muse-Glimmer-1.5-30B-Derisked', kind: 'chat', coding: true, vision: false },
        { id: 'DeepSeek-V4.1-Flash', kind: 'chat', coding: true, vision: false },
      ],
      roles: plan.roles,
      fallbacks: plan.fallbacks,
      checkerPool: plan.checkerPool,
    });
    expect(reconciledNoVision.roles.chat_orchestrator).toBe('blackfrost4:DeepSeek-V4.1-Flash');
    expect(reconciledNoVision.roles.vision_describe).toBeUndefined();
    expect(reconciledNoVision.roles.pdf_ocr).toBeUndefined();
    expect(reconciledNoVision.roles.computer_vision).toBeUndefined();
    expect(reconciledNoVision.roles.grounding).toBeUndefined();
    expect(reconciledNoVision.adjustments.some((a) => a.includes('Muse-Glimmer-1.5-30B-Derisked'))).toBe(true);

    // Case 2: detect() marks Muse-Glimmer vision:false but DeepSeek vision:true -> swaps vision seats automatically
    const reconciledSwapped = reconcileSeatPlanWithEndpointModels({
      endpointLabel: 'blackfrost4',
      models: [
        { id: 'Muse-Glimmer-1.5-30B-Derisked', kind: 'chat', coding: true, vision: false },
        { id: 'DeepSeek-V4.1-Flash', kind: 'chat', coding: true, vision: true },
      ],
      roles: plan.roles,
      fallbacks: plan.fallbacks,
      checkerPool: plan.checkerPool,
    });
    expect(reconciledSwapped.roles.vision_describe).toBe('blackfrost4:DeepSeek-V4.1-Flash');
    expect(reconciledSwapped.fallbacks.vision_describe).toBeUndefined();
  });

  it('rewrites all role, fallback, and checker specs when the endpoint slug is renamed', () => {
    const rewritten = rewriteSeatPlanEndpointLabel(
      'local-vllm',
      'blackfrost',
      { chat_orchestrator: 'local-vllm:m1', utility: 'other:m2' },
      { chat_orchestrator: 'local-vllm:m3' },
      ['local-vllm:m3', 'other:m4'],
    );
    expect(rewritten.roles).toEqual({ chat_orchestrator: 'blackfrost:m1', utility: 'other:m2' });
    expect(rewritten.fallbacks).toEqual({ chat_orchestrator: 'blackfrost:m3' });
    expect(rewritten.checkerPool).toEqual(['blackfrost:m3', 'other:m4']);
  });
});
