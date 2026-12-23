'use client';

/**
 * SetupWizard — interactive, self-provisioning 6-step setup experience for
 * self-hosted Digby (`/setup` full-page theater and embedded inside
 * Account → Admin → Setup).
 *
 * Uses smooth directional fade/slide transitions (motion/react with
 * prefers-reduced-motion support), quick-setup presets, live model discovery,
 * intelligent auto-seat mapping, collapsible advanced settings, and an
 * animated live provisioning + smoke-test sequence backed by Digby's real
 * Admin APIs.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import NextLink from 'next/link';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { toast } from 'sonner';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Laptop,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Rocket,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, copyTextToClipboard } from '@/lib/utils';
import {
  adminApi,
  deployApi,
  instanceSetupApi,
  type InstanceSetup,
  type WebSearchConfigSaveInput,
  type WebSearchProviderId,
} from '@/lib/api/digby';
import {
  autoPoolsApi,
  modelEndpointsApi,
  modelRolesApi,
  type EndpointModel,
  type FrontierProviderId,
  type FrontierProviderView,
  type ModelEndpoint,
} from '@/lib/api/model-endpoints';
import {
  buildEndpointModelsPayload,
  buildOptionalEnvSnippet,
  classifyDiscoveredModel,
  computeAutoSeatPlan,
  getSetupPreset,
  OPTIONAL_ENV_EXTRAS,
  reconcileSeatPlanWithEndpointModels,
  rewriteSeatPlanEndpointLabel,
  SETUP_PRESETS,
  slugifyEndpointLabel,
  WIZARD_SEAT_CARDS,
  WIZARD_STEPS,
  type EndpointQuickChip,
  type OptionalEnvExtraId,
  type SetupPresetId,
} from '@/lib/setup-wizard';

export interface SetupWizardProps {
  /** 'page' renders the spacious full-screen theater (/setup); 'embedded' renders inside Admin → Setup. */
  mode?: 'page' | 'embedded';
  /** Optional initial InstanceSetup snapshot already fetched by the parent. */
  initialSetup?: InstanceSetup | null;
  /** Called after live provisioning finishes so parent checklists refresh immediately. */
  onProvisioned?: (freshSetup: InstanceSetup | null) => void;
  /** Optional close handler when embedded inside Admin → Setup. */
  onClose?: () => void;
}

type ProvisionTaskStatus = 'pending' | 'running' | 'done' | 'warn' | 'error';

interface ProvisionTask {
  id: string;
  label: string;
  status: ProvisionTaskStatus;
  detail?: string;
}

interface VerificationProbeRow {
  seat: string;
  label: string;
  ok: boolean;
  latencyMs?: number;
  detail?: string;
}

const PRESET_ICONS: Record<SetupPresetId, typeof Laptop> = {
  local_ollama: Laptop,
  selfhost_cluster: Server,
  sovereign_cql: ShieldCheck,
  cloud_frontier: Cloud,
  hybrid_custom: SlidersHorizontal,
};

const SEARCH_OPTIONS: Array<{
  id: WebSearchProviderId | 'none';
  title: string;
  badge: string;
  description: string;
}> = [
  {
    id: 'none',
    title: 'Offline / Skip for now',
    badge: 'Air-Gapped',
    description: 'Run strictly on local models and uploaded files with no outbound search traffic.',
  },
  {
    id: 'searxng',
    title: 'SearXNG',
    badge: 'Self-Hosted',
    description: 'Point Digby at your own SearXNG instance — zero third-party search keys.',
  },
  {
    id: 'brave',
    title: 'Brave Search',
    badge: 'Simple Key',
    description: 'Fast web search API with generous free tier and instant setup.',
  },
  {
    id: 'kagi',
    title: 'Kagi Search',
    badge: 'High Signal',
    description: 'Ad-free search API tailored for research and technical lookups.',
  },
  {
    id: 'brightdata',
    title: 'Bright Data',
    badge: 'Full Web + Browser',
    description: 'SERP search plus full JavaScript page reading and markdown scraping.',
  },
];

const KIND_BADGE_LABELS: Record<string, string> = {
  chat: 'Chat',
  embeddings: 'Embeddings',
  rerank: 'Rerank',
  asr: 'Voice ASR',
  tts: 'Voice TTS',
  decision: 'Decision',
  image: 'Image',
  video: 'Video',
};

export function SetupWizard({
  mode = 'page',
  initialSetup = null,
  onProvisioned,
  onClose,
}: SetupWizardProps) {
  const router = useRouter();
  const reducedMotion = useReducedMotion();

  // ── Navigation & animation direction ───────────────────────────────────────
  const [stepIndex, setStepIndex] = useState(0);
  const [direction, setDirection] = useState<1 | -1>(1);

  // ── Live server snapshots ──────────────────────────────────────────────────
  const [setup, setSetup] = useState<InstanceSetup | null>(initialSetup);
  const [existingEndpoints, setExistingEndpoints] = useState<ModelEndpoint[]>([]);
  const [frontierProviders, setFrontierProviders] = useState<FrontierProviderView[]>([]);
  const [loadingContext, setLoadingContext] = useState(!initialSetup);
  const [canProvisionFramework, setCanProvisionFramework] = useState(false);

  // ── Step 1: Preset ─────────────────────────────────────────────────────────
  const [presetId, setPresetId] = useState<SetupPresetId>('local_ollama');
  const activePreset = useMemo(() => getSetupPreset(presetId), [presetId]);

  // ── Step 2: Model endpoint discovery ───────────────────────────────────────
  const [selectedExistingId, setSelectedExistingId] = useState<string | null>(null);
  const [selectedFrontierId, setSelectedFrontierId] = useState<FrontierProviderId | null>(null);
  const [endpointLabel, setEndpointLabel] = useState(activePreset.defaultEndpointLabel);
  const [baseUrl, setBaseUrl] = useState(activePreset.defaultBaseUrl);
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [providerShape, setProviderShape] = useState<'openai_chat' | 'systemone' | 'systemone_chat'>('openai_chat');
  const [maxTools, setMaxTools] = useState('');
  const [detectCapabilities, setDetectCapabilities] = useState(activePreset.defaultDetectCapabilities);
  const [showAdvancedEndpoint, setShowAdvancedEndpoint] = useState(false);

  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeDetail, setProbeDetail] = useState<string | null>(null);
  const [discoveredIds, setDiscoveredIds] = useState<string[]>([]);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const [manualModelInput, setManualModelInput] = useState('');

  // ── Step 3: Seat blueprint & autonomy ──────────────────────────────────────
  const [rolesMap, setRolesMap] = useState<Record<string, string>>({});
  const [fallbacksMap, setFallbacksMap] = useState<Record<string, string>>({});
  const [checkerPool, setCheckerPool] = useState<string[]>([]);
  const [seatNotes, setSeatNotes] = useState<string[]>([]);
  const [showAdvancedSeats, setShowAdvancedSeats] = useState(false);
  const [applyToSessions, setApplyToSessions] = useState(true);
  const [fleetSupervisorOn, setFleetSupervisorOn] = useState(true);
  const [projectSupervisorsOn, setProjectSupervisorsOn] = useState(true);
  const [alwaysAutoMode, setAlwaysAutoMode] = useState(false);
  const [autonomyTouched, setAutonomyTouched] = useState(false);

  // ── Step 4: Capabilities (Web Search, Framework, Optional .env) ───────────
  const [searchProvider, setSearchProvider] = useState<WebSearchProviderId | 'none'>('none');
  const [searxngUrl, setSearxngUrl] = useState('http://host.docker.internal:8080');
  const [searchApiKey, setSearchApiKey] = useState('');
  const [brightDataZone, setBrightDataZone] = useState('');
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchTestOutcome, setSearchTestOutcome] = useState<{ ok: boolean; message: string } | null>(null);
  const [provisionFramework, setProvisionFramework] = useState(false);
  const [showAdvancedExtras, setShowAdvancedExtras] = useState(false);
  const [selectedExtras, setSelectedExtras] = useState<OptionalEnvExtraId[]>([]);

  // ── Step 5 & 6: Live provisioning & verification ───────────────────────────
  const [provisioning, setProvisioning] = useState(false);
  const [provisionTasks, setProvisionTasks] = useState<ProvisionTask[]>([]);
  const [provisionFailed, setProvisionFailed] = useState<string | null>(null);
  const [verificationRows, setVerificationRows] = useState<VerificationProbeRow[]>([]);
  const [finalSetup, setFinalSetup] = useState<InstanceSetup | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wizardRootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    };
  }, []);

  // Scroll the host scroll container (#main on /setup and /admin) back to the
  // top whenever the user advances or steps back so tall steps never open
  // scrolled halfway down.
  useEffect(() => {
    if (stepIndex === 0) return;
    try {
      const scroller = wizardRootRef.current?.closest('main, [id="main"]');
      if (scroller && typeof (scroller as HTMLElement).scrollTo === 'function') {
        (scroller as HTMLElement).scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
      }
    } catch {
      // jsdom / non-scrollable test container — safe no-op
    }
  }, [stepIndex, reducedMotion]);

  // ── Hydrate live server context on mount ───────────────────────────────────
  const hydrateContext = useCallback(async () => {
    setLoadingContext(true);
    try {
      const [setupRes, endpointsRes, frontierRes, upstreamRes, webCfg] = await Promise.all([
        initialSetup ? Promise.resolve(initialSetup) : instanceSetupApi.get().catch(() => null),
        modelEndpointsApi.list().catch(() => []),
        modelEndpointsApi.listFrontierProviders().catch(() => []),
        deployApi.upstreamStatus().catch(() => null),
        adminApi.getWebSearchConfig().catch(() => null),
      ]);
      if (setupRes) setSetup(setupRes);
      setExistingEndpoints(endpointsRes);
      setFrontierProviders(frontierRes);

      const hasForkRepo = Boolean(upstreamRes?.targets?.forkRepo && !upstreamRes?.targets?.blockedReason);
      setCanProvisionFramework(hasForkRepo);
      if (hasForkRepo && !upstreamRes?.frameworkProjectId) {
        setProvisionFramework(true);
      }

      if (
        webCfg?.activeProvider &&
        (webCfg.providers?.[webCfg.activeProvider as 'searxng' | 'brave' | 'kagi']?.configured ||
          webCfg.source !== null ||
          webCfg.storeConfigured)
      ) {
        setSearchProvider(webCfg.activeProvider);
        const sx = webCfg.providers?.searxng?.baseUrl;
        if (sx) setSearxngUrl(sx);
      }
    } finally {
      setLoadingContext(false);
    }
  }, [initialSetup]);

  useEffect(() => {
    void hydrateContext();
  }, [hydrateContext]);

  const goToStep = useCallback((nextIndex: number) => {
    setDirection(nextIndex >= stepIndex ? 1 : -1);
    setStepIndex(nextIndex);
  }, [stepIndex]);

  const selectPreset = useCallback((id: SetupPresetId) => {
    const preset = getSetupPreset(id);
    setPresetId(id);
    setSelectedExistingId(null);
    setSelectedFrontierId(null);
    setEndpointLabel(preset.defaultEndpointLabel);
    setBaseUrl(preset.defaultBaseUrl);
    setApiKey('');
    setDetectCapabilities(preset.defaultDetectCapabilities);
    setProbeError(null);
    setProbeDetail(null);
    if (searchProvider === 'none' && preset.defaultSearchProvider !== 'none') {
      setSearchProvider(preset.defaultSearchProvider);
    }
  }, [searchProvider]);

  const applyQuickChip = useCallback((chip: EndpointQuickChip) => {
    setSelectedExistingId(null);
    setSelectedFrontierId(chip.frontierProvider ?? null);
    setEndpointLabel(chip.endpointLabel);
    setBaseUrl(chip.baseUrl);
    setApiKey('');
    setProbeError(null);
    setProbeDetail(null);
  }, []);

  const selectExistingEndpoint = useCallback((ep: ModelEndpoint) => {
    setSelectedExistingId(ep.id);
    setSelectedFrontierId(null);
    setEndpointLabel(ep.label);
    setBaseUrl(ep.baseUrl);
    setApiKey('');
    const activeIds = (ep.models || []).filter((m) => !m.unservable).map((m) => m.id);
    setDiscoveredIds(activeIds);
    setSelectedModelIds(activeIds);
    setProbeError(null);
    setProbeDetail(`Loaded ${activeIds.length} registered model${activeIds.length === 1 ? '' : 's'} from "${ep.label}".`);

    const plan = computeAutoSeatPlan(ep.label, buildEndpointModelsPayload(activeIds, ep.models));
    setRolesMap(plan.roles);
    setFallbacksMap(plan.fallbacks);
    setCheckerPool(plan.checkerPool);
    setSeatNotes(plan.notes);
  }, []);

  // Recompute auto seat plan whenever user explicitly requests it or after probing
  const rebuildAutoSeats = useCallback(
    (labelToUse: string, modelIds: string[], existingModels: EndpointModel[] = []) => {
      const payload = buildEndpointModelsPayload(modelIds, existingModels);
      const plan = computeAutoSeatPlan(labelToUse, payload);
      setRolesMap(plan.roles);
      setFallbacksMap(plan.fallbacks);
      setCheckerPool(plan.checkerPool);
      setSeatNotes(plan.notes);
    },
    [],
  );

  const handleEndpointLabelChange = useCallback(
    (rawNext: string) => {
      const prevSlug = slugifyEndpointLabel(endpointLabel, activePreset.defaultEndpointLabel);
      const nextSlug = slugifyEndpointLabel(rawNext, activePreset.defaultEndpointLabel);
      setEndpointLabel(rawNext);
      // If the user typed a brand-new slug that no longer matches the previously
      // selected endpoint, unlink selectedExistingId unless it matches another saved row.
      const matchByLabel = existingEndpoints.find((e) => e.label === nextSlug);
      if (matchByLabel) {
        setSelectedExistingId(matchByLabel.id);
      } else if (selectedExistingId) {
        const currentExisting = existingEndpoints.find((e) => e.id === selectedExistingId);
        if (currentExisting && currentExisting.label !== nextSlug) {
          setSelectedExistingId(null);
        }
      }
      if (prevSlug !== nextSlug) {
        const rewritten = rewriteSeatPlanEndpointLabel(prevSlug, nextSlug, rolesMap, fallbacksMap, checkerPool);
        setRolesMap(rewritten.roles);
        setFallbacksMap(rewritten.fallbacks);
        setCheckerPool(rewritten.checkerPool);
      }
    },
    [
      activePreset.defaultEndpointLabel,
      checkerPool,
      endpointLabel,
      existingEndpoints,
      fallbacksMap,
      rolesMap,
      selectedExistingId,
    ],
  );

  // Live probe against POST /admin/model-endpoints/probe
  const handleProbeEndpoint = useCallback(async () => {
    const cleanUrl = baseUrl.trim();
    if (!cleanUrl) {
      setProbeError('Enter a server URL first (for example http://host.docker.internal:11434/v1).');
      return;
    }
    setProbing(true);
    setProbeError(null);
    setProbeDetail(null);
    try {
      const frontierMatch = selectedFrontierId
        ? frontierProviders.find((fp) => fp.id === selectedFrontierId && fp.envKeyPresent)
        : undefined;
      const res = await modelEndpointsApi.probe({
        baseUrl: cleanUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(selectedExistingId && !apiKey.trim() ? { endpointId: selectedExistingId } : {}),
        ...(frontierMatch && !apiKey.trim() ? { apiKeyEnv: frontierMatch.envKey } : {}),
      });
      if (!res.ok) {
        setProbeError(res.error || 'Could not connect to that endpoint. Verify the URL and API key.');
        return;
      }
      const models = Array.isArray(res.models) ? res.models : [];
      setDiscoveredIds(models);
      // Pre-select up to 12 discovered models (all models for typical local/lab gateways)
      const initialPick = models.length <= 16 ? models : models.slice(0, 12);
      setSelectedModelIds(initialPick);
      const slug = slugifyEndpointLabel(endpointLabel, activePreset.defaultEndpointLabel);
      setEndpointLabel(slug);
      const existingRow = existingEndpoints.find((e) => e.id === selectedExistingId);
      rebuildAutoSeats(slug, initialPick, existingRow?.models ?? []);
      setProbeDetail(
        res.detail ||
          `Connected — discovered ${models.length} model${models.length === 1 ? '' : 's'}${res.completionAuth === 'ok' ? ' and verified completion auth' : ''}.`,
      );
      toast.success(`Connected · ${models.length} model${models.length === 1 ? '' : 's'} discovered`);
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Connection failed.';
      setProbeError(msg);
    } finally {
      setProbing(false);
    }
  }, [
    activePreset.defaultEndpointLabel,
    apiKey,
    baseUrl,
    endpointLabel,
    existingEndpoints,
    frontierProviders,
    rebuildAutoSeats,
    selectedExistingId,
    selectedFrontierId,
  ]);

  const handleAddManualModel = useCallback(() => {
    const id = manualModelInput.trim();
    if (!id) return;
    const next = selectedModelIds.includes(id) ? selectedModelIds : [...selectedModelIds, id];
    const slug = slugifyEndpointLabel(endpointLabel, activePreset.defaultEndpointLabel);
    const existingRow = existingEndpoints.find((e) => e.id === selectedExistingId);
    setDiscoveredIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setSelectedModelIds(next);
    rebuildAutoSeats(slug, next, existingRow?.models ?? []);
    setManualModelInput('');
  }, [activePreset.defaultEndpointLabel, endpointLabel, existingEndpoints, manualModelInput, rebuildAutoSeats, selectedExistingId, selectedModelIds]);

  const toggleSelectedModel = useCallback(
    (id: string) => {
      const next = selectedModelIds.includes(id)
        ? selectedModelIds.filter((x) => x !== id)
        : [...selectedModelIds, id];
      const slug = slugifyEndpointLabel(endpointLabel, activePreset.defaultEndpointLabel);
      const existingRow = existingEndpoints.find((e) => e.id === selectedExistingId);
      setSelectedModelIds(next);
      rebuildAutoSeats(slug, next, existingRow?.models ?? []);
    },
    [activePreset.defaultEndpointLabel, endpointLabel, existingEndpoints, rebuildAutoSeats, selectedExistingId, selectedModelIds],
  );

  // Build candidate specs for Step 3 dropdowns
  const normalizedSlug = useMemo(
    () => slugifyEndpointLabel(endpointLabel, activePreset.defaultEndpointLabel),
    [endpointLabel, activePreset.defaultEndpointLabel],
  );

  const selectedModelEntries = useMemo(() => {
    const existingRow = existingEndpoints.find((e) => e.id === selectedExistingId);
    return buildEndpointModelsPayload(selectedModelIds, existingRow?.models ?? []);
  }, [existingEndpoints, selectedExistingId, selectedModelIds]);

  const modelChoicesForKind = useCallback(
    (kindFilter: 'chat' | 'vision' | 'embeddings' | 'rerank' | 'asr' | 'tts' | 'decision') => {
      const classified = selectedModelEntries.map((m) => classifyDiscoveredModel(m.id, m));
      let filtered = classified;
      if (kindFilter === 'vision') {
        const vis = classified.filter((m) => m.kind === 'chat' && m.vision);
        filtered = vis.length > 0 ? vis : classified.filter((m) => m.kind === 'chat');
      } else {
        filtered = classified.filter((m) => m.kind === kindFilter);
      }
      return filtered.map((m) => ({
        spec: `${normalizedSlug}:${m.id}`,
        label: m.id,
        vision: m.vision,
      }));
    },
    [normalizedSlug, selectedModelEntries],
  );

  const handleSeatChange = useCallback((seatKey: string, nextSpec: string) => {
    const updatedKeys: string[] = [seatKey];
    if (nextSpec) {
      if (seatKey === 'vision_describe') {
        updatedKeys.push('pdf_ocr', 'browser_agent', 'computer_vision', 'grounding');
      } else if (seatKey === 'chat_orchestrator') {
        updatedKeys.push('supervisor', 'project_supervisor');
      } else if (seatKey === 'coding_default') {
        updatedKeys.push('coding_architect');
      } else if (seatKey === 'utility') {
        updatedKeys.push('coding_helper');
      }
    }
    setRolesMap((prev) => {
      const next = { ...prev };
      if (!nextSpec) delete next[seatKey];
      else next[seatKey] = nextSpec;
      // Mirror primary vision pick to specialized vision seats if not individually customized
      if (seatKey === 'vision_describe' && nextSpec) {
        next.pdf_ocr = nextSpec;
        next.browser_agent = nextSpec;
        next.computer_vision = nextSpec;
        next.grounding = nextSpec;
      }
      if (seatKey === 'chat_orchestrator' && nextSpec && !next.supervisor) {
        next.supervisor = nextSpec;
        next.project_supervisor = nextSpec;
      }
      if (seatKey === 'coding_default' && nextSpec) {
        next.coding_architect = nextSpec;
      }
      if (seatKey === 'utility' && nextSpec) {
        next.coding_helper = nextSpec;
      }
      return next;
    });
    if (nextSpec) {
      // Backend rejects any fallback equal to its seat's effective model (400):
      // drop colliding fallbacks across both the edited seat and its mirrors.
      setFallbacksMap((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const k of updatedKeys) {
          if (next[k] === nextSpec) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (seatKey === 'double_checker' && nextSpec) {
      setCheckerPool((prev) => {
        const rest = prev.filter((s) => s !== nextSpec);
        return [nextSpec, ...rest].slice(0, 3);
      });
    }
  }, []);

  // Live search test in Step 4
  const handleSaveAndTestSearch = useCallback(async () => {
    if (searchProvider === 'none') return;
    setTestingSearch(true);
    setSearchTestOutcome(null);
    try {
      const payload: WebSearchConfigSaveInput = { activeProvider: searchProvider };
      if (searchProvider === 'searxng') {
        payload.searxng = { baseUrl: searxngUrl.trim() };
      } else if (searchProvider === 'brave') {
        if (searchApiKey.trim()) payload.brave = { apiKey: searchApiKey.trim() };
      } else if (searchProvider === 'kagi') {
        if (searchApiKey.trim()) payload.kagi = { apiKey: searchApiKey.trim() };
      } else if (searchProvider === 'brightdata') {
        if (searchApiKey.trim()) payload.apiKey = searchApiKey.trim();
        if (brightDataZone.trim()) payload.zone = brightDataZone.trim();
        payload.enabled = true;
      }
      await adminApi.saveWebSearchConfig(payload);
      const res = await adminApi.testWebSearchConfig(searchProvider);
      if (res.ok) {
        setSearchTestOutcome({
          ok: true,
          message: `Search verified (${res.count} result${res.count === 1 ? '' : 's'} in ${res.ms} ms).`,
        });
        toast.success('Web search saved & verified');
      } else {
        setSearchTestOutcome({
          ok: false,
          message: res.error || 'Probe returned no results — check your URL or API key.',
        });
      }
    } catch (err: any) {
      setSearchTestOutcome({
        ok: false,
        message: err?.response?.data?.error || err?.message || 'Failed to save or test search.',
      });
    } finally {
      setTestingSearch(false);
    }
  }, [brightDataZone, searchApiKey, searchProvider, searxngUrl]);

  const toggleExtra = useCallback((id: OptionalEnvExtraId) => {
    setSelectedExtras((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const optionalEnvSnippet = useMemo(
    () => buildOptionalEnvSnippet(selectedExtras, setup?.instance.publicUrl),
    [selectedExtras, setup?.instance.publicUrl],
  );

  // ── Step 5: Execute real live provisioning sequence ───────────────────────
  const updateTask = useCallback((id: string, patch: Partial<ProvisionTask>) => {
    setProvisionTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const runProvisioning = useCallback(async () => {
    setProvisioning(true);
    setProvisionFailed(null);
    setVerificationRows([]);

    const shouldDetect = detectCapabilities && selectedModelEntries.length > 0 && selectedModelEntries.length <= 8;
    const shouldConfigureSearch =
      searchProvider !== 'none' &&
      (searchProvider === 'searxng' ? Boolean(searxngUrl.trim()) : Boolean(searchApiKey.trim()));

    const tasks: ProvisionTask[] = [
      { id: 'endpoint', label: `Save model endpoint "${normalizedSlug}"`, status: 'pending' },
      ...(shouldDetect
        ? [{ id: 'detect', label: 'Detect live model capabilities (streaming, tools, vision)', status: 'pending' as const }]
        : []),
      { id: 'roles', label: 'Assign model seats, fallbacks & Checker pool', status: 'pending' },
      ...(applyToSessions
        ? [{ id: 'apply_seats', label: 'Sync seat assignments to workspace sessions', status: 'pending' as const }]
        : []),
      ...(shouldConfigureSearch
        ? [{ id: 'search', label: `Configure ${searchProvider} web search`, status: 'pending' as const }]
        : []),
      ...(autonomyTouched
        ? [{ id: 'autonomy', label: 'Apply supervisor & autonomy preferences', status: 'pending' as const }]
        : []),
      ...(provisionFramework && canProvisionFramework
        ? [{ id: 'framework', label: 'Provision self-hosted Framework project', status: 'pending' as const }]
        : []),
      { id: 'verify', label: 'Run live model smoke verification', status: 'pending' },
      { id: 'finish', label: 'Finalize instance setup state', status: 'pending' },
    ];
    setProvisionTasks(tasks);

    try {
      // 1. Create or update endpoint (100% idempotent — refreshes live list first
      //    so retrying after an error or reusing a slug updates cleanly in place
      //    instead of failing with a duplicate-name 409).
      updateTask('endpoint', { status: 'running' });
      const parsedMaxTools = maxTools.trim() ? Number(maxTools.trim()) : undefined;
      const frontierEnvMatch = selectedFrontierId
        ? frontierProviders.find((fp) => fp.id === selectedFrontierId && fp.envKeyPresent && !apiKey.trim())
        : undefined;

      const latestEndpoints = await modelEndpointsApi.list().catch(() => existingEndpoints);
      const mergeEndpointModels = (target: ModelEndpoint) => {
        const selectedById = new Map(selectedModelEntries.map((m) => [m.id, m]));
        return [
          ...(target.models ?? []).map((existing) => selectedById.get(existing.id) ?? existing),
          ...selectedModelEntries.filter((m) => !(target.models ?? []).some((e) => e.id === m.id)),
        ];
      };
      const buildSettingsPatch = (target?: ModelEndpoint) =>
        parsedMaxTools && Number.isFinite(parsedMaxTools) && parsedMaxTools > 0
          ? { ...(target?.settings ?? {}), maxTools: parsedMaxTools }
          : target?.settings;

      let savedEndpoint: ModelEndpoint;
      if (frontierEnvMatch) {
        const reg = await modelEndpointsApi.registerFrontierProvider(frontierEnvMatch.id, {
          label: normalizedSlug,
          models: selectedModelIds,
        });
        savedEndpoint = reg.endpoint;
      } else {
        const existingById =
          latestEndpoints.find((e) => e.id === selectedExistingId) ??
          existingEndpoints.find((e) => e.id === selectedExistingId);
        const existingByLabel =
          latestEndpoints.find((e) => e.label === normalizedSlug) ??
          existingEndpoints.find((e) => e.label === normalizedSlug);
        const target = existingById ?? existingByLabel;

        const settingsPatch = buildSettingsPatch(target);

        if (target) {
          savedEndpoint = await modelEndpointsApi.update(target.id, {
            label: normalizedSlug,
            baseUrl: baseUrl.trim(),
            providerShape,
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
            models: mergeEndpointModels(target),
            ...(settingsPatch ? { settings: settingsPatch } : {}),
            enabled: true,
          });
        } else {
          try {
            savedEndpoint = await modelEndpointsApi.create({
              label: normalizedSlug,
              baseUrl: baseUrl.trim(),
              providerShape,
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              models: selectedModelEntries,
              ...(settingsPatch ? { settings: settingsPatch } : {}),
              enabled: true,
            });
          } catch (createErr: any) {
            const status = createErr?.response?.status;
            const msg = String(createErr?.response?.data?.error ?? createErr?.message ?? '');
            if (status === 409 || /already exists|duplicate/i.test(msg)) {
              const refreshedList = await modelEndpointsApi.list().catch(() => []);
              const conflict = refreshedList.find((e) => e.label === normalizedSlug);
              if (!conflict) throw createErr;
              const patch = buildSettingsPatch(conflict);
              savedEndpoint = await modelEndpointsApi.update(conflict.id, {
                label: normalizedSlug,
                baseUrl: baseUrl.trim(),
                providerShape,
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                models: mergeEndpointModels(conflict),
                ...(patch ? { settings: patch } : {}),
                enabled: true,
              });
            } else {
              throw createErr;
            }
          }
        }
      }

      // Immediately remember the saved endpoint so any Retry updates in place
      // rather than trying to create the same slug twice.
      setSelectedExistingId(savedEndpoint.id);
      setExistingEndpoints((prev) => {
        const base = latestEndpoints.length > 0 ? latestEndpoints : prev;
        const exists = base.some((e) => e.id === savedEndpoint.id);
        return exists
          ? base.map((e) => (e.id === savedEndpoint.id ? savedEndpoint : e))
          : [...base, savedEndpoint];
      });

      updateTask('endpoint', {
        status: 'done',
        detail: `"${savedEndpoint.label}" active with ${savedEndpoint.models.length} model${savedEndpoint.models.length === 1 ? '' : 's'}.`,
      });

      // 2. Optional capability detection (non-fatal if an endpoint times out).
      //    Merge any detected model entries back into `savedEndpoint.models` so
      //    Step 3 reconciles seats against the exact flags the server persisted.
      if (shouldDetect) {
        updateTask('detect', { status: 'running' });
        try {
          const det = await modelEndpointsApi.detect(savedEndpoint.id);
          const detectedById = new Map(
            (det.models ?? [])
              .filter((r) => Boolean(r?.entry?.id))
              .map((r) => [r.entry.id, r.entry]),
          );
          if (detectedById.size > 0) {
            savedEndpoint = {
              ...savedEndpoint,
              models: savedEndpoint.models.map((m) => detectedById.get(m.id) ?? m),
            };
            setExistingEndpoints((prev) =>
              prev.map((e) => (e.id === savedEndpoint.id ? savedEndpoint : e)),
            );
          }
          updateTask('detect', {
            status: 'done',
            detail: `Probed ${det.models?.length ?? selectedModelEntries.length} model(s).`,
          });
        } catch (e: any) {
          updateTask('detect', {
            status: 'warn',
            detail: `Skipped auto-detect (${e?.message || 'timed out'}) — heuristic flags kept.`,
          });
        }
      }

      // 3. Reconcile & assign model roles, fallbacks & autonomous Checker pool.
      //    Syncs against `savedEndpoint.models` post-detect so an unverified
      //    optional capability (e.g. [vision] returning false) never aborts setup.
      updateTask('roles', { status: 'running' });
      const rawRoles: Record<string, string> = {};
      for (const [k, v] of Object.entries(rolesMap)) {
        if (v && v.trim()) rawRoles[k] = v.trim();
      }
      const rawFallbacks: Record<string, string> = {};
      for (const [k, v] of Object.entries(fallbacksMap)) {
        const trimmed = v?.trim();
        if (trimmed && trimmed !== rawRoles[k]) rawFallbacks[k] = trimmed;
      }

      const rewrittenForSaved = rewriteSeatPlanEndpointLabel(
        normalizedSlug,
        savedEndpoint.label,
        rawRoles,
        rawFallbacks,
        checkerPool,
      );
      const reconciled = reconcileSeatPlanWithEndpointModels({
        endpointLabel: savedEndpoint.label,
        models: savedEndpoint.models,
        roles: rewrittenForSaved.roles,
        fallbacks: rewrittenForSaved.fallbacks,
        checkerPool: rewrittenForSaved.checkerPool,
      });

      const activeRoles: Record<string, string> = { ...reconciled.roles };
      const activeFallbacks: Record<string, string> = { ...reconciled.fallbacks };
      const activeCheckerPool: string[] = [...reconciled.checkerPool];
      const roleWarnings: string[] = [...reconciled.adjustments];

      setRolesMap(activeRoles);
      setFallbacksMap(activeFallbacks);
      setCheckerPool(activeCheckerPool);

      if (Object.keys(activeRoles).length > 0) {
        try {
          await modelRolesApi.update(activeRoles, activeFallbacks);
        } catch (bulkErr: any) {
          // If one optional seat failed a live server-side save gate (e.g.
          // embeddings dimension mismatch), save the required Lead seat first
          // and apply each optional seat individually so setup still finishes.
          const leadSpec = activeRoles.chat_orchestrator;
          if (!leadSpec) throw bulkErr;
          const leadFallback: Record<string, string> = activeFallbacks.chat_orchestrator
            ? { chat_orchestrator: activeFallbacks.chat_orchestrator }
            : {};
          try {
            await modelRolesApi.update({ chat_orchestrator: leadSpec }, leadFallback);
          } catch {
            // Retry without fallback if only the fallback was rejected
            await modelRolesApi.update({ chat_orchestrator: leadSpec }, {});
            delete activeFallbacks.chat_orchestrator;
          }
          for (const [seatKey, spec] of Object.entries(activeRoles)) {
            if (seatKey === 'chat_orchestrator') continue;
            const fbPatch: Record<string, string> = activeFallbacks[seatKey]
              ? { [seatKey]: activeFallbacks[seatKey] }
              : {};
            try {
              await modelRolesApi.update({ [seatKey]: spec }, fbPatch);
            } catch (seatErr: any) {
              if (activeFallbacks[seatKey]) {
                try {
                  await modelRolesApi.update({ [seatKey]: spec }, {});
                  delete activeFallbacks[seatKey];
                  continue;
                } catch {
                  // Fall through and record the optional seat skip below
                }
              }
              delete activeRoles[seatKey];
              delete activeFallbacks[seatKey];
              const reason = seatErr?.response?.data?.error || seatErr?.message || 'rejected by server';
              roleWarnings.push(`Skipped "${seatKey}" (${reason})`);
            }
          }
          setRolesMap({ ...activeRoles });
          setFallbacksMap({ ...activeFallbacks });
        }
      }

      let acceptedCheckerCount = 0;
      if (activeCheckerPool.length > 0) {
        try {
          const savedPools = await autoPoolsApi.update({ checker: activeCheckerPool });
          acceptedCheckerCount = Array.isArray(savedPools?.config?.pools?.checker)
            ? savedPools.config.pools.checker.length
            : activeCheckerPool.length;
        } catch (err: any) {
          const apiMsg = err?.response?.data?.error || err?.response?.data?.message || err?.message;
          roleWarnings.push(
            `checker pool skipped (${typeof apiMsg === 'string' && apiMsg.trim() ? apiMsg.trim() : 'rejected by server'})`,
          );
        }
      }
      const seatCount = Object.keys(activeRoles).length;
      if (roleWarnings.length > 0) {
        updateTask('roles', {
          status: 'warn',
          detail: `${seatCount} seat${seatCount === 1 ? '' : 's'} assigned${acceptedCheckerCount ? ` · ${acceptedCheckerCount} checker(s)` : ''} · ${roleWarnings.join(' ')}`,
        });
      } else {
        updateTask('roles', {
          status: 'done',
          detail: `${seatCount} seat${seatCount === 1 ? '' : 's'} assigned${acceptedCheckerCount ? ` · ${acceptedCheckerCount} checker model(s)` : ''}.`,
        });
      }

      // 4. Apply seats to existing workspace sessions
      if (applyToSessions) {
        updateTask('apply_seats', { status: 'running' });
        try {
          const report = await modelRolesApi.applySeats(false);
          updateTask('apply_seats', {
            status: 'done',
            detail: `Synced (${report.sessions.restamped} session${report.sessions.restamped === 1 ? '' : 's'} updated).`,
          });
        } catch {
          updateTask('apply_seats', { status: 'warn', detail: 'Skipped session restamp (no active sessions).' });
        }
      }

      // 5. Save web search config
      if (shouldConfigureSearch) {
        const providerToSave = searchProvider as WebSearchProviderId;
        updateTask('search', { status: 'running' });
        try {
          const payload: WebSearchConfigSaveInput = { activeProvider: providerToSave };
          if (providerToSave === 'searxng') payload.searxng = { baseUrl: searxngUrl.trim() };
          else if (providerToSave === 'brave') payload.brave = { apiKey: searchApiKey.trim() };
          else if (providerToSave === 'kagi') payload.kagi = { apiKey: searchApiKey.trim() };
          else if (providerToSave === 'brightdata') {
            payload.apiKey = searchApiKey.trim();
            if (brightDataZone.trim()) payload.zone = brightDataZone.trim();
            payload.enabled = true;
          }
          await adminApi.saveWebSearchConfig(payload);
          updateTask('search', { status: 'done', detail: `Active search backend: ${providerToSave}.` });
        } catch (e: any) {
          updateTask('search', {
            status: 'warn',
            detail: e?.response?.data?.error || e?.message || 'Could not save web search config.',
          });
        }
      }

      // 6. Autonomy switches
      if (autonomyTouched) {
        updateTask('autonomy', { status: 'running' });
        try {
          await adminApi.setSupervisorSwitch('fleet_supervisor_enabled', fleetSupervisorOn);
          await adminApi.setSupervisorSwitch('project_supervisors_enabled', projectSupervisorsOn);
          await adminApi.setPatienceAutoOnly(alwaysAutoMode);
          updateTask('autonomy', { status: 'done', detail: 'Autonomy preferences saved.' });
        } catch {
          updateTask('autonomy', { status: 'warn', detail: 'Some autonomy switches could not be updated.' });
        }
      }

      // 7. Provision Framework project
      if (provisionFramework && canProvisionFramework) {
        updateTask('framework', { status: 'running' });
        try {
          const fw = await deployApi.provisionFrameworkProject();
          updateTask('framework', {
            status: 'done',
            detail: fw.created ? `Created "${fw.project.name}".` : `Verified "${fw.project.name}".`,
          });
        } catch (e: any) {
          updateTask('framework', {
            status: 'warn',
            detail: e?.response?.data?.error || 'Framework provisioning skipped.',
          });
        }
      }

      // 8. Live smoke verification across configured primary seats
      updateTask('verify', { status: 'running' });
      const probesToRun: Array<{ seat: string; label: string }> = [
        { seat: 'chat_orchestrator', label: 'Digby Lead' },
      ];
      if (activeRoles.vision_describe) probesToRun.push({ seat: 'vision_describe', label: 'Vision' });
      if (activeRoles.embeddings) probesToRun.push({ seat: 'embeddings', label: 'Embeddings' });

      const probeResults: VerificationProbeRow[] = [];
      for (const p of probesToRun) {
        try {
          const r = await modelRolesApi.test(p.seat);
          probeResults.push({
            seat: p.seat,
            label: p.label,
            ok: Boolean(r.ok),
            latencyMs: r.latencyMs,
            detail: r.ok ? r.detail : r.error,
          });
        } catch (e: any) {
          probeResults.push({
            seat: p.seat,
            label: p.label,
            ok: false,
            detail: e?.response?.data?.error || e?.message || 'Probe failed',
          });
        }
      }
      setVerificationRows(probeResults);
      const passedCount = probeResults.filter((r) => r.ok).length;
      updateTask('verify', {
        status: passedCount === probeResults.length ? 'done' : 'warn',
        detail: `${passedCount} of ${probeResults.length} live probes passed.`,
      });

      // 9. Stamp setup_wizard_completed & reload setup state
      updateTask('finish', { status: 'running' });
      try {
        await adminApi.updateSetting('setup_wizard_completed', new Date().toISOString());
      } catch {
        // Best-effort completion marker
      }
      const refreshed = await instanceSetupApi.get().catch(() => null);
      if (refreshed) {
        setSetup(refreshed);
        setFinalSetup(refreshed);
      }
      onProvisioned?.(refreshed);
      updateTask('finish', { status: 'done', detail: 'Instance configuration saved.' });

      toast.success('Your Digby instance is provisioned and ready!');
      // Smoothly transition to the completion screen
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = setTimeout(() => {
        setDirection(1);
        setStepIndex(5);
      }, reducedMotion ? 0 : 300);
    } catch (err: any) {
      const message = err?.response?.data?.error || err?.message || 'Provisioning failed.';
      setProvisionFailed(message);
      setProvisionTasks((prev) =>
        prev.map((t) => (t.status === 'running' ? { ...t, status: 'error', detail: message } : t)),
      );
      toast.error(message);
    } finally {
      setProvisioning(false);
    }
  }, [
    alwaysAutoMode,
    apiKey,
    applyToSessions,
    autonomyTouched,
    baseUrl,
    brightDataZone,
    canProvisionFramework,
    checkerPool,
    detectCapabilities,
    existingEndpoints,
    fallbacksMap,
    fleetSupervisorOn,
    frontierProviders,
    maxTools,
    normalizedSlug,
    onProvisioned,
    projectSupervisorsOn,
    providerShape,
    provisionFramework,
    reducedMotion,
    rolesMap,
    searchApiKey,
    searchProvider,
    searxngUrl,
    selectedExistingId,
    selectedFrontierId,
    selectedModelEntries,
    selectedModelIds,
    updateTask,
  ]);

  // ── Step transition variants ───────────────────────────────────────────────
  const stepVariants = useMemo(
    () => ({
      enter: (dir: number) => ({
        opacity: 0,
        x: reducedMotion ? 0 : dir * 22,
      }),
      center: {
        opacity: 1,
        x: 0,
      },
      exit: (dir: number) => ({
        opacity: 0,
        x: reducedMotion ? 0 : dir * -22,
      }),
    }),
    [reducedMotion],
  );

  const canContinueFromModels = selectedModelIds.length > 0 && Boolean(baseUrl.trim());
  const canContinueFromSeats = Boolean(rolesMap.chat_orchestrator);
  const progressPct = Math.round(((stepIndex + 1) / WIZARD_STEPS.length) * 100);

  const handleCopySnippet = useCallback(async (text: string, label: string) => {
    try {
      await copyTextToClipboard(text);
      toast.success(`Copied ${label}`);
    } catch {
      toast.error('Could not copy — select the text manually.');
    }
  }, []);

  const readySummary = finalSetup ?? setup;

  return (
    <div
      ref={wizardRootRef}
      data-testid="setup-wizard"
      className={cn(
        'w-full rounded-2xl border border-line bg-raised text-ink shadow-sm',
        mode === 'page' ? 'mx-auto max-w-3xl p-6 sm:p-8' : 'p-5 sm:p-6',
      )}
    >
      {/* ── Top Header & Progress Rail ──────────────────────────────────────── */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-medium text-ink-3">
              <Sparkles className="size-3.5 text-ink-2 shrink-0" aria-hidden />
              <span>Digby Self-Hosted Setup Wizard</span>
              <span aria-hidden>·</span>
              <span data-testid="setup-wizard-step-counter">
                Step {stepIndex + 1} of {WIZARD_STEPS.length}
              </span>
            </div>
            <h2 className="text-lg sm:text-xl font-semibold tracking-tight text-ink">
              {WIZARD_STEPS[stepIndex].label}
            </h2>
          </div>

          <div className="flex items-center gap-2">
            {readySummary && (
              <Badge
                variant={readySummary.summary.missingRequired.length === 0 ? 'success' : 'secondary'}
                className="text-[11px]"
                data-testid="setup-wizard-readiness-pill"
              >
                {readySummary.summary.ready} / {readySummary.summary.total} ready
              </Badge>
            )}
            {onClose && (
              <Button variant="ghost" size="sm" onClick={onClose} className="h-8 text-xs">
                Close
              </Button>
            )}
          </div>
        </div>

        {/* Animated progress track */}
        <div className="space-y-2.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover" aria-hidden>
            <motion.div
              className="h-full rounded-full bg-send"
              initial={false}
              animate={{ width: `${progressPct}%` }}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : { type: 'spring', stiffness: 260, damping: 28 }
              }
            />
          </div>

          {/* Clickable step breadcrumbs */}
          <nav aria-label="Setup steps" className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
            {WIZARD_STEPS.map((s) => {
              const isCurrent = s.index === stepIndex;
              const isDone = s.index < stepIndex;
              const clickable = !provisioning && s.index < stepIndex && stepIndex < 5;
              return (
                <button
                  key={s.id}
                  type="button"
                  disabled={!clickable}
                  onClick={() => clickable && goToStep(s.index)}
                  data-testid={`wizard-step-tab-${s.id}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  className={cn(
                    'flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left text-[11px] font-medium transition-colors',
                    isCurrent
                      ? 'border-ink bg-surface text-ink'
                      : isDone
                        ? 'border-line bg-bg-2 text-ink-2 hover:bg-hover cursor-pointer'
                        : 'border-transparent bg-transparent text-ink-3 cursor-default',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center rounded-full text-[10px]',
                      isCurrent
                        ? 'bg-send text-send-ink'
                        : isDone
                          ? 'bg-success-soft text-ok'
                          : 'bg-hover text-ink-3',
                    )}
                  >
                    {isDone ? <Check className="size-2.5" aria-hidden /> : s.index + 1}
                  </span>
                  <span className="truncate">{s.shortLabel}</span>
                </button>
              );
            })}
          </nav>
        </div>
      </div>

      {/* ── Animated Step Content Stage ─────────────────────────────────────── */}
      <div className="mt-6 min-h-[340px]">
        <AnimatePresence mode="wait" custom={direction} initial={false}>
          <motion.div
            key={WIZARD_STEPS[stepIndex].id}
            custom={direction}
            variants={stepVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={
              reducedMotion
                ? { duration: 0.01 }
                : { duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }
            }
          >
            {/* ════════════════ STEP 1: WELCOME & QUICK PRESETS ════════════════ */}
            {stepIndex === 0 && (
              <div className="space-y-5" data-testid="wizard-step-preset">
                <p className="text-sm leading-relaxed text-ink-2">
                  Choose how you want to run AI models on this Digby instance. Every preset pre-fills sensible defaults
                  — you can inspect or customize every model, seat, and capability in the steps ahead.
                </p>

                {/* Live environment detection bar */}
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface/70 px-3.5 py-2.5 text-xs text-ink-2">
                  {loadingContext ? (
                    <span className="inline-flex items-center gap-1.5 text-ink-3">
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      Scanning server environment…
                    </span>
                  ) : (
                    <>
                      <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                        <CheckCircle2 className="size-3.5 text-ok" aria-hidden />
                        Server online
                      </span>
                      {setup?.instance.publicUrl && (
                        <span className="rounded-md bg-raised border border-line px-2 py-0.5 font-mono text-[11px] text-ink-2">
                          {setup.instance.publicUrl.replace(/^https?:\/\//, '')}
                        </span>
                      )}
                      {existingEndpoints.length > 0 && (
                        <span className="rounded-md bg-raised border border-line px-2 py-0.5 text-[11px] text-ink-2">
                          {existingEndpoints.length} existing endpoint{existingEndpoints.length === 1 ? '' : 's'}
                        </span>
                      )}
                      {frontierProviders.some((fp) => fp.envKeyPresent) && (
                        <span className="rounded-md bg-success-soft px-2 py-0.5 text-[11px] text-ok">
                          API keys detected in .env
                        </span>
                      )}
                    </>
                  )}
                </div>

                {/* Preset cards grid */}
                <div className="grid gap-3 sm:grid-cols-2">
                  {SETUP_PRESETS.map((preset) => {
                    const Icon = PRESET_ICONS[preset.id];
                    const selected = preset.id === presetId;
                    return (
                      <motion.button
                        key={preset.id}
                        type="button"
                        whileHover={reducedMotion ? undefined : { y: -1 }}
                        whileTap={reducedMotion ? undefined : { scale: 0.99 }}
                        onClick={() => selectPreset(preset.id)}
                        data-testid={`wizard-preset-${preset.id}`}
                        aria-pressed={selected}
                        className={cn(
                          'group relative flex flex-col justify-between rounded-xl border p-4 text-left transition-all',
                          selected
                            ? 'border-ink bg-surface shadow-sm ring-1 ring-ink/10'
                            : 'border-line bg-bg-2/60 hover:border-line-2 hover:bg-surface/70',
                        )}
                      >
                        <div className="space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div
                              className={cn(
                                'flex size-8 items-center justify-center rounded-lg border transition-colors',
                                selected
                                  ? 'border-ink bg-send text-send-ink'
                                  : 'border-line bg-raised text-ink-2 group-hover:text-ink',
                              )}
                            >
                              <Icon className="size-4" aria-hidden />
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="text-[10px] font-normal">
                                {preset.badge}
                              </Badge>
                              {selected && (
                                <span className="flex size-5 items-center justify-center rounded-full bg-send text-send-ink">
                                  <Check className="size-3" aria-hidden />
                                </span>
                              )}
                            </div>
                          </div>

                          <div>
                            <h3 className="text-sm font-semibold text-ink">{preset.title}</h3>
                            <p className="text-[11px] font-medium text-ink-3">{preset.subtitle}</p>
                          </div>
                          <p className="text-xs leading-relaxed text-ink-2">{preset.description}</p>
                        </div>
                      </motion.button>
                    );
                  })}
                </div>

                {/* Selected preset highlights */}
                <div className="rounded-xl border border-line bg-surface/50 px-4 py-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">
                    Included with {activePreset.title}
                  </p>
                  <ul className="mt-2 grid gap-1.5 sm:grid-cols-3">
                    {activePreset.highlights.map((h) => (
                      <li key={h} className="flex items-start gap-1.5 text-xs text-ink-2">
                        <Check className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden />
                        <span>{h}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {/* ════════════════ STEP 2: CONNECT AI MODELS ════════════════ */}
            {stepIndex === 1 && (
              <div className="space-y-5" data-testid="wizard-step-models">
                <p className="text-sm leading-relaxed text-ink-2">
                  Point Digby at your OpenAI-compatible model server and run a live connection probe. Digby will
                  discover every served model automatically.
                </p>

                {/* Existing endpoints or detected server .env frontier keys */}
                {existingEndpoints.length > 0 && (
                  <div className="space-y-2 rounded-xl border border-line bg-surface/60 p-3.5">
                    <p className="text-xs font-medium text-ink">Already registered on this instance</p>
                    <div className="flex flex-wrap gap-2">
                      {existingEndpoints.map((ep) => {
                        const active = selectedExistingId === ep.id;
                        return (
                          <button
                            key={ep.id}
                            type="button"
                            onClick={() => selectExistingEndpoint(ep)}
                            data-testid={`wizard-existing-ep-${ep.label}`}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                              active
                                ? 'border-ink bg-send text-send-ink'
                                : 'border-line bg-raised text-ink hover:bg-hover',
                            )}
                          >
                            <Server className="size-3.5" aria-hidden />
                            <span>{ep.label}</span>
                            <span className="opacity-75">({ep.models.length})</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {frontierProviders.some((fp) => fp.envKeyPresent) && (
                  <div className="space-y-2 rounded-xl border border-line bg-surface/60 p-3.5">
                    <p className="text-xs font-medium text-ink">Server environment keys ready to use</p>
                    <div className="flex flex-wrap gap-2">
                      {frontierProviders
                        .filter((fp) => fp.envKeyPresent)
                        .map((fp) => (
                          <button
                            key={fp.id}
                            type="button"
                            onClick={() => {
                              setSelectedExistingId(null);
                              setSelectedFrontierId(fp.id);
                              setEndpointLabel(fp.label);
                              setBaseUrl(fp.baseUrl);
                              setApiKey('');
                              setProbeError(null);
                              setProbeDetail(`Ready to probe ${fp.name} using server env ${fp.envKey}.`);
                            }}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                              selectedFrontierId === fp.id
                                ? 'border-ink bg-send text-send-ink'
                                : 'border-line bg-raised text-ink hover:bg-hover',
                            )}
                          >
                            <CheckCircle2 className="size-3.5 text-ok" aria-hidden />
                            <span>{fp.name}</span>
                            <code className="text-[10px] opacity-75">{fp.envKey}</code>
                          </button>
                        ))}
                    </div>
                  </div>
                )}

                {/* Quick-fill provider chips */}
                {activePreset.quickChips.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="text-[11px] font-medium uppercase tracking-wide text-ink-3">
                      Quick fill
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {activePreset.quickChips.map((chip) => {
                        const isMatch = baseUrl.trim() === chip.baseUrl;
                        return (
                          <button
                            key={chip.id}
                            type="button"
                            onClick={() => applyQuickChip(chip)}
                            data-testid={`wizard-chip-${chip.id}`}
                            className={cn(
                              'rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                              isMatch
                                ? 'border-ink bg-send text-send-ink'
                                : 'border-line bg-bg-2 text-ink-2 hover:bg-hover hover:text-ink',
                            )}
                          >
                            {chip.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Endpoint name + URL + API key inputs */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="wizard-ep-name" className="text-xs font-medium text-ink">
                        Endpoint name
                      </label>
                      {existingEndpoints.some((e) => e.id === selectedExistingId || e.label === normalizedSlug) ? (
                        <span className="text-[11px] text-ink-3" data-testid="wizard-ep-update-badge">
                          Will update existing <code className="font-mono text-ink-2">{normalizedSlug}</code>
                        </span>
                      ) : (
                        <span className="font-mono text-[11px] text-ink-3">slug: {normalizedSlug}</span>
                      )}
                    </div>
                    <input
                      id="wizard-ep-name"
                      data-testid="wizard-ep-name"
                      type="text"
                      value={endpointLabel}
                      onChange={(e) => handleEndpointLabelChange(e.target.value)}
                      placeholder="e.g. ollama or my-gpu-server"
                      className="w-full rounded-xl border border-line bg-bg px-3.5 py-2 text-sm font-mono text-ink placeholder:text-ink-3 focus:border-ink focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <label htmlFor="wizard-base-url" className="text-xs font-medium text-ink">
                      Server base URL (OpenAI-compatible <code className="font-mono text-[11px]">/v1</code>)
                    </label>
                    <input
                      id="wizard-base-url"
                      data-testid="wizard-base-url"
                      type="url"
                      value={baseUrl}
                      onChange={(e) => {
                        setBaseUrl(e.target.value);
                        setProbeError(null);
                      }}
                      placeholder="http://host.docker.internal:11434/v1"
                      className="w-full rounded-xl border border-line bg-bg px-3.5 py-2.5 text-sm font-mono text-ink placeholder:text-ink-3 focus:border-ink focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <div className="flex items-center justify-between">
                      <label htmlFor="wizard-api-key" className="text-xs font-medium text-ink">
                        API Key {activePreset.requiresApiKey ? '' : '(optional for local servers)'}
                      </label>
                      {selectedExistingId && !apiKey && (
                        <span className="text-[11px] text-ink-3">Leave blank to keep stored key</span>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        id="wizard-api-key"
                        data-testid="wizard-api-key"
                        type={showApiKey ? 'text' : 'password'}
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder={
                          activePreset.requiresApiKey
                            ? 'Paste API key (encrypted at rest — never echoed back)'
                            : 'Optional — leave blank if your local server needs no key'
                        }
                        autoComplete="off"
                        className="w-full rounded-xl border border-line bg-bg px-3.5 py-2.5 pr-10 text-sm font-mono text-ink placeholder:text-ink-3 focus:border-ink focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowApiKey((v) => !v)}
                        aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-ink-3 hover:bg-hover hover:text-ink"
                      >
                        {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Live Probe button + outcome */}
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    onClick={() => void handleProbeEndpoint()}
                    disabled={probing || !baseUrl.trim()}
                    data-testid="wizard-probe-btn"
                    className="gap-2"
                  >
                    {probing ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                    ) : (
                      <Play className="size-3.5" aria-hidden />
                    )}
                    {probing ? 'Testing & discovering models…' : 'Test & Discover Models'}
                  </Button>

                  {probeDetail && !probeError && (
                    <span
                      data-testid="wizard-probe-success"
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-ok"
                    >
                      <CheckCircle2 className="size-4 shrink-0" aria-hidden />
                      {probeDetail}
                    </span>
                  )}
                </div>

                {probeError && (
                  <div
                    data-testid="wizard-probe-error"
                    className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
                  >
                    <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>{probeError}</span>
                  </div>
                )}

                {/* Discovered models picker */}
                {discoveredIds.length > 0 && (
                  <motion.div
                    initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="space-y-2.5 rounded-xl border border-line bg-surface/60 p-4"
                    data-testid="wizard-discovered-models"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        Models to register ({selectedModelIds.length} of {discoveredIds.length} selected)
                      </span>
                      <div className="flex items-center gap-2 text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedModelIds(discoveredIds);
                            rebuildAutoSeats(normalizedSlug, discoveredIds);
                          }}
                          className="text-ink-2 underline-offset-2 hover:text-ink hover:underline"
                        >
                          Select all
                        </button>
                        <span className="text-ink-3">·</span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedModelIds([]);
                            rebuildAutoSeats(normalizedSlug, []);
                          }}
                          className="text-ink-2 underline-offset-2 hover:text-ink hover:underline"
                        >
                          Clear
                        </button>
                      </div>
                    </div>

                    <div className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto pr-1">
                      {discoveredIds.map((id) => {
                        const checked = selectedModelIds.includes(id);
                        const info = classifyDiscoveredModel(id);
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => toggleSelectedModel(id)}
                            data-testid={`wizard-model-chip-${id}`}
                            aria-pressed={checked}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                              checked
                                ? 'border-ink bg-raised text-ink shadow-xs'
                                : 'border-line bg-bg-2/50 text-ink-3 hover:border-line-2 hover:text-ink-2',
                            )}
                          >
                            <span
                              className={cn(
                                'flex size-3.5 items-center justify-center rounded border',
                                checked ? 'border-ink bg-send text-send-ink' : 'border-line-2',
                              )}
                            >
                              {checked && <Check className="size-2.5" aria-hidden />}
                            </span>
                            <span className="font-mono text-[11.5px]">{id}</span>
                            <Badge variant="outline" className="px-1 py-0 text-[9.5px] font-normal">
                              {info.vision ? 'Chat + Vision' : KIND_BADGE_LABELS[info.kind] ?? 'Chat'}
                            </Badge>
                          </button>
                        );
                      })}
                    </div>
                  </motion.div>
                )}

                {/* Collapsible Advanced endpoint settings (progressive disclosure) */}
                <div className="rounded-xl border border-line bg-bg-2/40">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedEndpoint((v) => !v)}
                    aria-expanded={showAdvancedEndpoint}
                    data-testid="wizard-advanced-endpoint-toggle"
                    className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-ink-2 hover:text-ink"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showAdvancedEndpoint ? (
                        <ChevronDown className="size-3.5" aria-hidden />
                      ) : (
                        <ChevronRight className="size-3.5" aria-hidden />
                      )}
                      Advanced endpoint settings
                    </span>
                    <span className="font-mono text-[11px] text-ink-3">slug: {normalizedSlug}</span>
                  </button>

                  {showAdvancedEndpoint && (
                    <div className="space-y-3 border-t border-line px-4 py-3.5">
                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <label htmlFor="wizard-ep-label" className="text-[11px] font-medium text-ink-2">
                            Endpoint label
                          </label>
                          <input
                            id="wizard-ep-label"
                            type="text"
                            value={endpointLabel}
                            onChange={(e) => handleEndpointLabelChange(e.target.value)}
                            className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-mono text-ink"
                          />
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="wizard-ep-shape" className="text-[11px] font-medium text-ink-2">
                            API shape
                          </label>
                          <select
                            id="wizard-ep-shape"
                            value={providerShape}
                            onChange={(e) => setProviderShape(e.target.value as any)}
                            className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs text-ink"
                          >
                            <option value="openai_chat">OpenAI-compatible (/v1)</option>
                            <option value="systemone">Typed decisions (/systemone)</option>
                            <option value="systemone_chat">Typed decisions via /chat/completions</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="wizard-max-tools" className="text-[11px] font-medium text-ink-2">
                            Max tools cap (optional)
                          </label>
                          <input
                            id="wizard-max-tools"
                            type="number"
                            min={1}
                            max={500}
                            value={maxTools}
                            onChange={(e) => setMaxTools(e.target.value)}
                            placeholder="Auto"
                            className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-mono text-ink"
                          />
                        </div>
                      </div>

                      {/* Manual model ID entry for servers without /v1/models */}
                      <div className="space-y-1">
                        <label htmlFor="wizard-manual-model" className="text-[11px] font-medium text-ink-2">
                          Add a model ID manually (if your server does not list /v1/models)
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="wizard-manual-model"
                            data-testid="wizard-manual-model-input"
                            type="text"
                            value={manualModelInput}
                            onChange={(e) => setManualModelInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddManualModel();
                              }
                            }}
                            placeholder="e.g. llama3.3:70b"
                            className="flex-1 rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-mono text-ink"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={handleAddManualModel}
                            data-testid="wizard-add-manual-model"
                          >
                            Add model
                          </Button>
                        </div>
                      </div>

                      <label className="flex items-center gap-2 text-xs text-ink-2">
                        <input
                          type="checkbox"
                          checked={detectCapabilities}
                          onChange={(e) => setDetectCapabilities(e.target.checked)}
                          className="size-3.5 rounded"
                        />
                        Run live capability detection (streaming, tools, vision, context window) during provisioning
                      </label>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ════════════════ STEP 3: SEAT BLUEPRINT ════════════════ */}
            {stepIndex === 2 && (
              <div className="space-y-5" data-testid="wizard-step-seats">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm leading-relaxed text-ink-2">
                    Digby automatically mapped your models to every active role. Adjust any seat below or keep the
                    recommended layout.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      const existingRow = existingEndpoints.find((e) => e.id === selectedExistingId);
                      rebuildAutoSeats(normalizedSlug, selectedModelIds, existingRow?.models ?? []);
                      toast.success('Re-applied smart seat mapping');
                    }}
                    className="gap-1.5 text-xs"
                  >
                    <RefreshCw className="size-3.5" aria-hidden />
                    Auto-assign
                  </Button>
                </div>

                {seatNotes.length > 0 && (
                  <div className="rounded-xl border border-line bg-surface/60 px-3.5 py-2.5 space-y-1">
                    {seatNotes.map((note) => (
                      <p key={note} className="flex items-start gap-1.5 text-xs text-ink-2">
                        <Sparkles className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-hidden />
                        <span>{note}</span>
                      </p>
                    ))}
                  </div>
                )}

                {/* Primary 6 seats */}
                <div className="grid gap-3 sm:grid-cols-2">
                  {WIZARD_SEAT_CARDS.filter((c) => c.group === 'primary').map((card) => {
                    const choices = modelChoicesForKind(card.kindFilter);
                    const value = rolesMap[card.key] ?? '';
                    return (
                      <div
                        key={card.key}
                        className="rounded-xl border border-line bg-bg-2/50 p-3.5 space-y-2"
                        data-testid={`wizard-seat-${card.key}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink">{card.label}</span>
                          {card.key === 'chat_orchestrator' && (
                            <Badge variant="outline" className="text-[10px]">
                              Required
                            </Badge>
                          )}
                        </div>
                        <p className="text-[11px] leading-snug text-ink-3">{card.description}</p>
                        <select
                          aria-label={card.label}
                          value={value}
                          onChange={(e) => handleSeatChange(card.key, e.target.value)}
                          className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-mono text-ink"
                        >
                          <option value="">
                            {choices.length === 0 ? 'No matching model selected' : '— Unset (default) —'}
                          </option>
                          {choices.map((c) => (
                            <option key={c.spec} value={c.spec}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                </div>

                {/* Collapsible Advanced seats & autonomy switches */}
                <div className="rounded-xl border border-line bg-bg-2/40">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedSeats((v) => !v)}
                    aria-expanded={showAdvancedSeats}
                    data-testid="wizard-advanced-seats-toggle"
                    className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-ink-2 hover:text-ink"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showAdvancedSeats ? (
                        <ChevronDown className="size-3.5" aria-hidden />
                      ) : (
                        <ChevronRight className="size-3.5" aria-hidden />
                      )}
                      Advanced seats, fallbacks &amp; autonomy controls
                    </span>
                    <span className="text-[11px] text-ink-3">
                      {Object.keys(rolesMap).length} total seats mapped
                    </span>
                  </button>

                  {showAdvancedSeats && (
                    <div className="space-y-4 border-t border-line px-4 py-4">
                      <div className="grid gap-3 sm:grid-cols-2">
                        {WIZARD_SEAT_CARDS.filter((c) => c.group === 'advanced').map((card) => {
                          const choices = modelChoicesForKind(card.kindFilter);
                          const value = rolesMap[card.key] ?? '';
                          return (
                            <div key={card.key} className="space-y-1">
                              <label className="text-[11px] font-medium text-ink-2">{card.label}</label>
                              <select
                                aria-label={card.label}
                                value={value}
                                onChange={(e) => handleSeatChange(card.key, e.target.value)}
                                className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-mono text-ink"
                              >
                                <option value="">
                                  {choices.length === 0 ? 'None discovered' : '— Unset —'}
                                </option>
                                {choices.map((c) => (
                                  <option key={c.spec} value={c.spec}>
                                    {c.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          );
                        })}
                      </div>

                      <div className="space-y-2 border-t border-line pt-3">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">
                          Workspace &amp; autonomy
                        </p>
                        <label className="flex items-center gap-2 text-xs text-ink-2">
                          <input
                            type="checkbox"
                            checked={applyToSessions}
                            onChange={(e) => setApplyToSessions(e.target.checked)}
                            className="size-3.5"
                          />
                          Apply updated seat assignments to any existing coding sessions
                        </label>
                        <label className="flex items-center gap-2 text-xs text-ink-2">
                          <input
                            type="checkbox"
                            checked={fleetSupervisorOn}
                            onChange={(e) => {
                              setFleetSupervisorOn(e.target.checked);
                              setAutonomyTouched(true);
                            }}
                            className="size-3.5"
                          />
                          Enable Fleet Supervisor background sweeps
                        </label>
                        <label className="flex items-center gap-2 text-xs text-ink-2">
                          <input
                            type="checkbox"
                            checked={projectSupervisorsOn}
                            onChange={(e) => {
                              setProjectSupervisorsOn(e.target.checked);
                              setAutonomyTouched(true);
                            }}
                            className="size-3.5"
                          />
                          Enable Project Supervisors for repository workflows
                        </label>
                        <label className="flex items-center gap-2 text-xs text-ink-2">
                          <input
                            type="checkbox"
                            checked={alwaysAutoMode}
                            onChange={(e) => {
                              setAlwaysAutoMode(e.target.checked);
                              setAutonomyTouched(true);
                            }}
                            className="size-3.5"
                          />
                          Lock chats to Always-Auto routing mode
                        </label>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ════════════════ STEP 4: CAPABILITIES & WORKSPACE ════════════════ */}
            {stepIndex === 3 && (
              <div className="space-y-5" data-testid="wizard-step-capabilities">
                <p className="text-sm leading-relaxed text-ink-2">
                  Optionally add live web search (stored encrypted in your database — no restart needed) and prepare
                  your self-hosted workspace.
                </p>

                {/* Web Search cards */}
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                    <Globe className="size-3.5 text-ink-2" aria-hidden />
                    <span>Live Web Search</span>
                  </div>

                  <div className="grid gap-2 sm:grid-cols-3">
                    {SEARCH_OPTIONS.map((opt) => {
                      const active = searchProvider === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setSearchProvider(opt.id);
                            setSearchTestOutcome(null);
                          }}
                          data-testid={`wizard-search-${opt.id}`}
                          aria-pressed={active}
                          className={cn(
                            'rounded-xl border p-3 text-left transition-all',
                            active
                              ? 'border-ink bg-surface shadow-xs'
                              : 'border-line bg-bg-2/50 hover:border-line-2 hover:bg-surface/60',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-semibold text-ink">{opt.title}</span>
                            <Badge variant="outline" className="text-[9.5px] font-normal">
                              {opt.badge}
                            </Badge>
                          </div>
                          <p className="mt-1 text-[11px] leading-snug text-ink-3">{opt.description}</p>
                        </button>
                      );
                    })}
                  </div>

                  {searchProvider !== 'none' && (
                    <motion.div
                      initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="rounded-xl border border-line bg-surface/60 p-3.5 space-y-3"
                    >
                      {searchProvider === 'searxng' ? (
                        <div className="space-y-1">
                          <label htmlFor="wizard-searxng-url" className="text-xs font-medium text-ink">
                            SearXNG Base URL
                          </label>
                          <input
                            id="wizard-searxng-url"
                            type="url"
                            value={searxngUrl}
                            onChange={(e) => setSearxngUrl(e.target.value)}
                            placeholder="http://host.docker.internal:8080"
                            className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-xs font-mono text-ink"
                          />
                        </div>
                      ) : (
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className={cn('space-y-1', searchProvider !== 'brightdata' && 'sm:col-span-2')}>
                            <label htmlFor="wizard-search-key" className="text-xs font-medium text-ink">
                              {searchProvider === 'brave'
                                ? 'Brave Search API Key'
                                : searchProvider === 'kagi'
                                  ? 'Kagi API Token'
                                  : 'Bright Data API Key'}
                            </label>
                            <input
                              id="wizard-search-key"
                              type="password"
                              value={searchApiKey}
                              onChange={(e) => setSearchApiKey(e.target.value)}
                              placeholder="Encrypted at rest — never echoed back"
                              autoComplete="off"
                              className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-xs font-mono text-ink"
                            />
                          </div>
                          {searchProvider === 'brightdata' && (
                            <div className="space-y-1">
                              <label htmlFor="wizard-bd-zone" className="text-xs font-medium text-ink">
                                Web Unlocker Zone (optional)
                              </label>
                              <input
                                id="wizard-bd-zone"
                                type="text"
                                value={brightDataZone}
                                onChange={(e) => setBrightDataZone(e.target.value)}
                                placeholder="web_unlocker1"
                                className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-xs font-mono text-ink"
                              />
                            </div>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={testingSearch}
                          onClick={() => void handleSaveAndTestSearch()}
                          className="gap-1.5 text-xs"
                        >
                          {testingSearch ? (
                            <Loader2 className="size-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Search className="size-3.5" aria-hidden />
                          )}
                          Save &amp; Test Search
                        </Button>
                        {searchTestOutcome && (
                          <span
                            className={cn(
                              'text-xs font-medium',
                              searchTestOutcome.ok ? 'text-ok' : 'text-destructive',
                            )}
                          >
                            {searchTestOutcome.message}
                          </span>
                        )}
                      </div>
                    </motion.div>
                  )}
                </div>

                {/* Framework auto-provisioning toggle (shown when SELF_REPO is configured) */}
                {canProvisionFramework && (
                  <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface/60 p-3.5">
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-ink">Provision Self-Hosted Framework Project</p>
                      <p className="text-[11px] text-ink-3">
                        Registers your fork repository automatically so Smart Upstream Sync and one-click deploys work
                        immediately.
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      aria-label="Provision Framework project"
                      checked={provisionFramework}
                      onChange={(e) => setProvisionFramework(e.target.checked)}
                      className="mt-1 size-4 shrink-0"
                    />
                  </div>
                )}

                {/* Collapsible Optional .env Extras generator */}
                <div className="rounded-xl border border-line bg-bg-2/40">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedExtras((v) => !v)}
                    aria-expanded={showAdvancedExtras}
                    data-testid="wizard-advanced-extras-toggle"
                    className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-ink-2 hover:text-ink"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showAdvancedExtras ? (
                        <ChevronDown className="size-3.5" aria-hidden />
                      ) : (
                        <ChevronRight className="size-3.5" aria-hidden />
                      )}
                      Optional integrations &amp; .env snippet generator (OAuth, Telegram, Custom Domain)
                    </span>
                    {selectedExtras.length > 0 && (
                      <Badge variant="outline" className="text-[10px]">
                        {selectedExtras.length} selected
                      </Badge>
                    )}
                  </button>

                  {showAdvancedExtras && (
                    <div className="space-y-3 border-t border-line px-4 py-3.5">
                      <p className="text-xs text-ink-3">
                        Check any optional integrations you plan to connect later and Digby will generate the exact{' '}
                        <code className="font-mono text-[11px]">.env</code> lines and callback URLs for this host.
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {OPTIONAL_ENV_EXTRAS.map((extra) => {
                          const on = selectedExtras.includes(extra.id);
                          return (
                            <label
                              key={extra.id}
                              className={cn(
                                'flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs transition-colors',
                                on ? 'border-ink bg-surface' : 'border-line bg-bg hover:bg-surface/50',
                              )}
                            >
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={() => toggleExtra(extra.id)}
                                className="mt-0.5 size-3.5"
                              />
                              <div>
                                <div className="font-medium text-ink">{extra.label}</div>
                                <div className="text-[11px] text-ink-3">{extra.description}</div>
                              </div>
                            </label>
                          );
                        })}
                      </div>

                      {optionalEnvSnippet && (
                        <div className="relative rounded-xl border border-line bg-bg p-3 pr-10">
                          <pre
                            data-testid="wizard-env-snippet"
                            className="max-h-44 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-ink-2"
                          >
                            {optionalEnvSnippet}
                          </pre>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label="Copy .env snippet"
                            onClick={() => void handleCopySnippet(optionalEnvSnippet, '.env snippet')}
                            className="absolute right-2 top-2 h-7 w-7 p-0"
                          >
                            <Copy className="size-3.5" />
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ════════════════ STEP 5: REVIEW & AUTO-PROVISION ════════════════ */}
            {stepIndex === 4 && (
              <div className="space-y-5" data-testid="wizard-step-provision">
                {provisionTasks.length === 0 ? (
                  <>
                    <p className="text-sm leading-relaxed text-ink-2">
                      Review your blueprint below, then click{' '}
                      <span className="font-medium text-ink">Provision My Digby Instance</span> to register your
                      endpoint, assign every seat, apply settings, and run a live verification check.
                    </p>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-line bg-surface/60 p-4 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                            <Cpu className="size-3.5 text-ink-2" aria-hidden />
                            AI Endpoint
                          </span>
                          <button
                            type="button"
                            onClick={() => goToStep(1)}
                            className="text-[11px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
                          >
                            Edit
                          </button>
                        </div>
                        <p className="font-mono text-xs text-ink">{normalizedSlug}</p>
                        <p className="truncate font-mono text-[11px] text-ink-3" title={baseUrl}>
                          {baseUrl}
                        </p>
                        <p className="text-xs text-ink-2">
                          {selectedModelIds.length} model{selectedModelIds.length === 1 ? '' : 's'} selected
                          {detectCapabilities ? ' · live capability detect ON' : ''}
                        </p>
                      </div>

                      <div className="rounded-xl border border-line bg-surface/60 p-4 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                            <Layers className="size-3.5 text-ink-2" aria-hidden />
                            Model Seats
                          </span>
                          <button
                            type="button"
                            onClick={() => goToStep(2)}
                            className="text-[11px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
                          >
                            Edit
                          </button>
                        </div>
                        <p className="text-xs text-ink">
                          Lead:{' '}
                          <code className="font-mono text-[11px]">
                            {rolesMap.chat_orchestrator?.split(':').slice(1).join(':') || 'Not set'}
                          </code>
                        </p>
                        <p className="text-xs text-ink-2">
                          {Object.keys(rolesMap).length} role{Object.keys(rolesMap).length === 1 ? '' : 's'} mapped
                          {checkerPool.length > 0 ? ` · ${checkerPool.length} checker(s)` : ''}
                        </p>
                        <p className="text-[11px] text-ink-3">
                          {applyToSessions ? 'Will sync active workspace sessions' : 'New sessions only'}
                        </p>
                      </div>

                      <div className="rounded-xl border border-line bg-surface/60 p-4 space-y-1.5 sm:col-span-2">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                            <Globe className="size-3.5 text-ink-2" aria-hidden />
                            Capabilities &amp; Workspace
                          </span>
                          <button
                            type="button"
                            onClick={() => goToStep(3)}
                            className="text-[11px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
                          >
                            Edit
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-2 text-xs text-ink-2">
                          <Badge variant="outline" className="font-normal">
                            Web Search: {searchProvider === 'none' ? 'Offline' : searchProvider}
                          </Badge>
                          {canProvisionFramework && (
                            <Badge variant="outline" className="font-normal">
                              Framework Project: {provisionFramework ? 'Auto-provision' : 'Skip'}
                            </Badge>
                          )}
                          {selectedExtras.length > 0 && (
                            <Badge variant="outline" className="font-normal">
                              {selectedExtras.length} optional .env integration{selectedExtras.length === 1 ? '' : 's'}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-center pt-2">
                      <Button
                        type="button"
                        size="lg"
                        onClick={() => void runProvisioning()}
                        data-testid="wizard-provision-btn"
                        className="gap-2 px-6"
                      >
                        <Rocket className="size-4" aria-hidden />
                        Provision My Digby Instance
                      </Button>
                    </div>
                  </>
                ) : (
                  /* Animated live provisioning checklist */
                  <div className="space-y-4" data-testid="wizard-provisioning-progress">
                    <div className="flex items-center gap-2 text-sm font-medium text-ink">
                      {provisioning ? (
                        <>
                          <Loader2 className="size-4 animate-spin text-ink-2" aria-hidden />
                          <span>Provisioning your Digby instance…</span>
                        </>
                      ) : provisionFailed ? (
                        <>
                          <AlertCircle className="size-4 text-destructive" aria-hidden />
                          <span>Provisioning paused with an error</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="size-4 text-ok" aria-hidden />
                          <span>Provisioning complete</span>
                        </>
                      )}
                    </div>

                    <div className="space-y-2">
                      {provisionTasks.map((task) => (
                        <motion.div
                          key={task.id}
                          layout={!reducedMotion}
                          initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          data-testid={`wizard-task-${task.id}`}
                          data-status={task.status}
                          className={cn(
                            'flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs transition-colors',
                            task.status === 'running'
                              ? 'border-ink bg-surface'
                              : task.status === 'done'
                                ? 'border-success-border bg-success-faint'
                                : task.status === 'warn'
                                  ? 'border-warn/40 bg-warn/8'
                                  : task.status === 'error'
                                    ? 'border-destructive/40 bg-destructive/5'
                                    : 'border-line bg-bg-2/40 text-ink-3',
                          )}
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <span className="mt-0.5 shrink-0">
                              {task.status === 'running' && <Loader2 className="size-3.5 animate-spin text-ink" />}
                              {task.status === 'done' && <CheckCircle2 className="size-3.5 text-ok" />}
                              {task.status === 'warn' && <AlertTriangle className="size-3.5 text-warn-ink" />}
                              {task.status === 'error' && <AlertCircle className="size-3.5 text-destructive" />}
                              {task.status === 'pending' && (
                                <span className="block size-3.5 rounded-full border border-line-2" />
                              )}
                            </span>
                            <div className="min-w-0">
                              <p className="font-medium text-ink">{task.label}</p>
                              {task.detail && <p className="mt-0.5 text-[11px] text-ink-3">{task.detail}</p>}
                            </div>
                          </div>
                        </motion.div>
                      ))}
                    </div>

                    {provisionFailed && !provisioning && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button
                          type="button"
                          onClick={() => void runProvisioning()}
                          data-testid="wizard-retry-provision-btn"
                          className="gap-1.5 text-xs"
                        >
                          <RefreshCw className="size-3.5" aria-hidden />
                          Retry Provisioning
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            setProvisionTasks([]);
                            setProvisionFailed(null);
                            goToStep(2);
                          }}
                          className="text-xs"
                        >
                          Edit Seats
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            setProvisionTasks([]);
                            setProvisionFailed(null);
                            goToStep(1);
                          }}
                          className="text-xs"
                        >
                          Back to Model Settings
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ════════════════ STEP 6: ALL SET & LAUNCH ════════════════ */}
            {stepIndex === 5 && (
              <div className="space-y-6 py-2 text-center" data-testid="wizard-step-complete">
                <motion.div
                  initial={reducedMotion ? false : { scale: 0.85, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 260, damping: 20 }}
                  className="mx-auto flex size-14 items-center justify-center rounded-2xl border border-success-border bg-success-soft text-ok"
                >
                  <CheckCircle2 className="size-7" aria-hidden />
                </motion.div>

                <div className="space-y-1.5">
                  <h3 className="text-xl font-semibold tracking-tight text-ink">
                    Your Digby instance is ready
                  </h3>
                  <p className="mx-auto max-w-lg text-sm text-ink-2">
                    Models are connected, seats are assigned, and your instance passed live verification. You can adjust
                    anything anytime from the <span className="font-medium text-ink">Admin Console</span>.
                  </p>
                </div>

                {/* Live verification latency pills */}
                {verificationRows.length > 0 && (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {verificationRows.map((row) => (
                      <div
                        key={row.seat}
                        data-testid={`wizard-verify-${row.seat}`}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium',
                          row.ok
                            ? 'border-success-border bg-success-faint text-ok'
                            : 'border-warn/40 bg-warn/8 text-warn-ink',
                        )}
                      >
                        {row.ok ? (
                          <Check className="size-3.5" aria-hidden />
                        ) : (
                          <AlertTriangle className="size-3.5" aria-hidden />
                        )}
                        <span>{row.label}</span>
                        {typeof row.latencyMs === 'number' && row.ok && (
                          <span className="font-mono text-[11px] opacity-80">{row.latencyMs} ms</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {optionalEnvSnippet && (
                  <div className="mx-auto max-w-xl rounded-xl border border-line bg-surface/60 p-3.5 text-left space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-ink">
                        Optional .env integrations you selected
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleCopySnippet(optionalEnvSnippet, '.env snippet')}
                        className="h-7 gap-1 text-[11px]"
                      >
                        <Copy className="size-3" aria-hidden />
                        Copy .env block
                      </Button>
                    </div>
                    <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-ink-2">
                      {optionalEnvSnippet}
                    </pre>
                  </div>
                )}

                {/* Native Mac desktop app companion handoff (hidden when already inside Digby.app) */}
                {typeof window !== 'undefined' && !(window as any).__digbyDesktop && (
                  <div
                    className="mx-auto max-w-xl rounded-xl border border-line bg-surface/60 px-4 py-3 text-left flex flex-wrap items-center justify-between gap-3"
                    data-testid="wizard-mac-app-handoff"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                        <Laptop className="size-3.5 text-ink-2 shrink-0" aria-hidden />
                        <span>Use Digby as a native Mac app too</span>
                      </div>
                      <p className="text-[11px] text-ink-3 leading-relaxed">
                        Your browser and the Mac app share this exact server, models, and chats — plus 1-click local updates and push-to-talk.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <a
                        href="https://github.com/canada-quant/digby/releases/latest"
                        target="_blank"
                        rel="noreferrer"
                      >
                        <Button type="button" variant="outline" size="sm" className="h-7 gap-1 text-[11px]">
                          <Download className="size-3" aria-hidden />
                          Download Mac App
                        </Button>
                      </a>
                      <a
                        href={`digby://connect?server=${encodeURIComponent(window.location.origin)}`}
                        title="Connect Digby for Mac directly to this server"
                      >
                        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 text-[11px]">
                          <ExternalLink className="size-3" aria-hidden />
                          Open in Mac App
                        </Button>
                      </a>
                    </div>
                  </div>
                )}

                {/* Launch actions */}
                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  <Button
                    type="button"
                    size="lg"
                    onClick={() => router.push('/digby')}
                    data-testid="wizard-launch-chat"
                    className="gap-2"
                  >
                    Start Chatting with Digby
                    <ArrowRight className="size-4" aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    asChild
                  >
                    <NextLink href="/admin" className="gap-2">
                      <Wrench className="size-4" aria-hidden />
                      Open Admin Console
                    </NextLink>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setProvisionTasks([]);
                      setProvisionFailed(null);
                      goToStep(0);
                    }}
                    className="text-xs text-ink-3 hover:text-ink"
                  >
                    Run wizard again
                  </Button>
                </div>
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* ── Footer Navigation Bar (Steps 1–5 before provisioning starts) ─────── */}
      {stepIndex < 5 && (
        <div className="mt-6 flex items-center justify-between gap-3 border-t border-line pt-4">
          <Button
            type="button"
            variant="ghost"
            disabled={stepIndex === 0 || provisioning}
            onClick={() => goToStep(stepIndex - 1)}
            data-testid="wizard-back-btn"
            className="gap-1.5"
          >
            <ArrowLeft className="size-4" aria-hidden />
            Back
          </Button>

          <div className="flex items-center gap-2">
            {stepIndex === 1 && !canContinueFromModels && (
              <span className="hidden text-xs text-ink-3 sm:inline">
                Test your server or select at least 1 model to continue
              </span>
            )}
            {stepIndex < 4 && (
              <Button
                type="button"
                disabled={
                  provisioning ||
                  (stepIndex === 1 && !canContinueFromModels) ||
                  (stepIndex === 2 && !canContinueFromSeats)
                }
                onClick={() => goToStep(stepIndex + 1)}
                data-testid="wizard-next-btn"
                className="gap-1.5"
              >
                Continue
                <ArrowRight className="size-4" aria-hidden />
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SetupWizard;
