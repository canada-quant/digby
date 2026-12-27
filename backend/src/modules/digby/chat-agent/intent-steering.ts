/**
 * Zero-latency deterministic intent steering (0ms, no LLM calls).
 *
 * Consumes already-computed per-turn routing signals (`turnPlan.cls`, `taskKind`,
 * heuristic mode, attachments, project, history depth, locale) and distills a
 * compact `<= 420`-char `[TURN INTENT]` steering cue for `turnVolatileContext`
 * ONLY (never `cacheStableContext`, preserving KV-cache prefix hits).
 *
 * Trivial acknowledgments and greetings return `volatilityBlock: ''` so fast
 * casual turns pay zero token overhead.
 */

export type ExecutionPosture =
  | 'direct_execute'
  | 'clarify_first'
  | 'research_then_act'
  | 'conversational';

export interface IntentSteeringInput {
  message: string;
  hasAttachments: boolean;
  hasProject: boolean;
  projectName?: string | null;
  historyTurns: number;
  turnPlanCls?: {
    stakes?: number;
    contested?: number;
    multiStep?: number;
    followUp?: number;
    pQuick?: number;
    pStd?: number;
  } | null;
  taskKind?: { kind?: string; harm?: number } | null;
  heuristicMode?: string;
  locale?: 'en-CA' | 'fr-CA';
  machineTriggered?: boolean;
}

export interface IntentSteeringResult {
  posture: ExecutionPosture;
  inferredGoal: string;
  ambiguityScore: number;
  volatilityBlock: string;
}

const MAX_VOLATILITY_CHARS = 420;

const TRIVIAL_ACK_RE =
  /^(?:ok(?:ay)?|k|kk|thanks?(?:\s+you)?|thx|ty|merci(?:\s+beaucoup)?|great|awesome|perfect|parfait|super|cool|nice|got\s+it|sounds\s+good|yes|yep|yeah|oui|no|nope|non|hi|hey|hello|bonjour|salut|good\s+(?:morning|afternoon|evening)|yo|sure|cheers|lol|haha)[!.,\s]*$/i;

const ACT_DIRECTLY_OVERRIDE_RE =
  /\b(?:just\s+(?:do|pick|make|build|write|go)|go\s+ahead|use\s+your\s+(?:best\s+)?judgment|don'?t\s+ask|no\s+questions|pick\s+the\s+best|fais[-\s]?le\s+directement|sans\s+poser\s+de\s+questions|choisis\s+le\s+meilleur)\b/i;

/** Open-ended creation/planning action verbs (never bare deliverable nouns). */
const OPEN_CREATION_VERB_RE =
  /\b(?:create|design|build|plan|draft|launch|write|make\s+(?:me|us|a|an)|organize|architect|redesign|propose|develop|craft|conçois|concevoir|crée|créer|planifie|planifier|organise|organiser|rédige|rédiger|lance|lancer|construis|construire)\b/i;

/** Underspecified deliverable/planning nouns — only elevate ambiguity when paired with a creation/planning verb. */
const OPEN_CREATION_DELIVERABLE_RE =
  /\b(?:poster|flyer|logo|brand(?:ing)?|website|landing\s+page|app|campaign|event|itinerary|trip|wedding|roadmap|strategy|proposal|pitch|deck|presentation|dashboard|newsletter|brochure|invitation|onboarding|architecture|affiche|campagne|site\s+web|stratégie|itinéraire|présentation|feuille\s+de\s+route)\b/i;

/** High-leverage planning/architecture verbs starting an imperative request. */
const IMPERATIVE_PLAN_VERB_RE =
  /^(?:please\s+|can\s+you\s+|could\s+you\s+|help\s+(?:me|us)\s+(?:to\s+)?|let'?s\s+)?(?:design|architect|redesign|plan|organize|propose|conçois|planifie|organise)\b/i;

const IRREVERSIBLE_EXTERNAL_RE =
  /\b(?:send\s+(?:an?\s+)?(?:email|message|invite|invoice|broadcast)|publish\s+(?:to|on)|post\s+(?:to|on)\s+(?:x|twitter|linkedin|slack|discord|telegram)|delete\s+all|drop\s+(?:the\s+)?(?:database|table)|wire\s+money|pay\s+the|envoie\s+(?:un\s+)?(?:courriel|e-?mail|message)|publie\s+sur|supprime\s+tout)\b/i;

const CONCRETE_LOOKUP_OR_UTILITY_RE =
  /^(?:what\s+(?:is|are|was|were|does|do|did|kind|type|app|tool|command|file|version|time|date|[a-z]+\s+(?:is|are|was|were|does|do|did|opens?|works?|means?|causes?|uses?|runs?))\b|who\s+(?:is|was|are|were|created|built|wrote|made)\b|when\s+(?:is|was|were|did|does|do)\b|where\s+(?:is|are|was|were|can\s+i\s+find)\b|how\s+(?:many|much|far|long|old|does|do|did|is|are|was|were|to\s+convert|do\s+i\s+convert)\b|tell\s+me\s+(?:about|what|when|where|who|how)\b|convert\b|calculate\b|compute\b|translate\b|summarize\b|explain\b|define\b|list\s+\d+|give\s+me\s+\d+|combien\b|qu'est-ce\s+que|explique\b|traduis\b|résume\b|convertis\b|calcule\b|donne-moi\s+\d+|quel(?:le)?s?\s+(?:est|sont|application|outil))/i;

const RESEARCH_SIGNAL_RE =
  /\b(?:latest|current|today|recent|news|price|pricing|benchmark|compare|comparison|versus|\bvs\.?\b|research|investigate|audit|verify|fact[-\s]?check|deep\s+dive|market\s+analysis|competitors?|actualités|récents?|compar(?:e|aison)|recherche|vérifie|audit)\b/i;

const CONVERSATIONAL_SIGNAL_RE =
  /^(?:how\s+are\s+you|what\s+do\s+you\s+think\s+about|i'?m\s+feeling|tell\s+me\s+a\s+joke|chat\s+with\s+me|comment\s+(?:ça\s+va|vas-tu)|raconte-moi\s+une\s+blague)\b/i;

/**
 * Cut-off / incomplete bare fragments (e.g. "So I just want to.", "Can you help
 * me with", "Je veux juste") where the user accidentally hit Enter before naming
 * any task. These must NEVER trigger a blocking `ask_user` confirmation modal —
 * reply naturally in 1–2 plain sentences so the user can type in the composer.
 */
const CUTOFF_TRAILING_WORD_RE =
  /\b(?:to|for|with|about|of|the|an|my|our|your|and|or|but|if|whether|de|du|des|pour|avec|sur|dans|le|la|les|un|une|mon|ma|mes|et|ou|que|qui)[.,\s…-]*$/i;
const CUTOFF_TRAILING_LOWER_A_RE = /\ba[.,\s…-]*$/;
const COMPLETE_SHORT_IDIOM_RE =
  /^(?:i'?d\s+(?:love|like|be\s+happy)\s+to|happy\s+to|glad\s+to|love\s+to|kind\s+of|sort\s+of|not\s+really|up\s+to\s+you)[!.,\s]*$/i;

export function isCutoffFragment(raw: string): boolean {
  const clean = String(raw ?? '').trim();
  if (!clean || clean.length > 48 || clean.includes('?')) return false;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 7) return false;
  if (ACT_DIRECTLY_OVERRIDE_RE.test(clean) || COMPLETE_SHORT_IDIOM_RE.test(clean)) return false;
  if (OPEN_CREATION_DELIVERABLE_RE.test(clean) || CONCRETE_LOOKUP_OR_UTILITY_RE.test(clean)) return false;
  return CUTOFF_TRAILING_WORD_RE.test(clean) || CUTOFF_TRAILING_LOWER_A_RE.test(clean);
}

function countConcreteSpecs(msg: string): number {
  let specs = 0;
  if (/\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b|\b\d{1,2}:\d{2}\b/i.test(msg)) specs += 1;
  if (/\b\d+(?:\.\d+)?\s*(?:px|mm|cm|in|km|mi|kg|lb|cad|usd|\$|€|%|words?|pages?|slides?|items?|days?|hours?|minutes?)\b/i.test(msg)) specs += 1;
  if (/https?:\/\/\S+/i.test(msg)) specs += 1;
  if (/```|`[^`]{3,}`/.test(msg)) specs += 1;
  if (/(?:^|\n)\s*(?:[-*•]|\d+[.)])\s+\S/.test(msg)) specs += 2;
  if ((msg.match(/["«»']/g)?.length ?? 0) >= 2) specs += 1;
  if ((msg.match(/:/g)?.length ?? 0) >= 2) specs += 1;
  return specs;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

function inferGoalPhrase(msg: string, posture: ExecutionPosture, projectName?: string | null): string {
  const clean = msg.replace(/\s+/g, ' ').trim();
  if (!clean) return 'respond to user';
  const snippet = clean.length > 90 ? `${clean.slice(0, 87).trimEnd()}...` : clean;
  if (posture === 'clarify_first') {
    return `scope missing requirements before executing "${snippet}"`;
  }
  if (posture === 'research_then_act') {
    return projectName
      ? `verify evidence and deliver for ${projectName}: "${snippet}"`
      : `gather verified evidence and deliver "${snippet}"`;
  }
  if (posture === 'conversational') {
    return `respond naturally to "${snippet}"`;
  }
  return projectName
    ? `execute directly in ${projectName}: "${snippet}"`
    : `deliver directly for "${snippet}"`;
}

export function buildIntentSteering(input: IntentSteeringInput): IntentSteeringResult {
  const raw = String(input.message ?? '').replace(/\u0000/g, '').trim();
  if (!raw || TRIVIAL_ACK_RE.test(raw)) {
    return {
      posture: 'conversational',
      inferredGoal: 'acknowledge',
      ambiguityScore: 0,
      volatilityBlock: '',
    };
  }

  if (!input.machineTriggered && !input.hasAttachments && !ACT_DIRECTLY_OVERRIDE_RE.test(raw) && isCutoffFragment(raw)) {
    const inferredGoal = inferGoalPhrase(raw, 'conversational', null);
    const volatilityBlock = [
      `[TURN INTENT] posture=conversational ambiguity=0.10`,
      `Goal: ${inferredGoal}.`,
      `Action: The user's message appears cut off before stating a task — reply briefly in plain prose inviting them to finish their thought; do NOT call ask_user or open a blocking question card.`,
    ].join('\n').slice(0, MAX_VOLATILITY_CHARS);
    return {
      posture: 'conversational',
      inferredGoal,
      ambiguityScore: 0.1,
      volatilityBlock,
    };
  }

  const cls = input.turnPlanCls ?? null;
  const stakes = typeof cls?.stakes === 'number' ? cls.stakes : 0;
  const contested = typeof cls?.contested === 'number' ? cls.contested : 0;
  const multiStep = typeof cls?.multiStep === 'number' ? cls.multiStep : 0;
  const followUpProb = typeof cls?.followUp === 'number' ? cls.followUp : 0;
  const harm = typeof input.taskKind?.harm === 'number' ? input.taskKind.harm : 0;

  const concreteSpecs = countConcreteSpecs(raw);
  const isConcreteLookup = CONCRETE_LOOKUP_OR_UTILITY_RE.test(raw);
  const hasCreationVerb = OPEN_CREATION_VERB_RE.test(raw);
  const hasDeliverableNoun = OPEN_CREATION_DELIVERABLE_RE.test(raw);
  const isOpenCreation =
    !isConcreteLookup &&
    ((hasCreationVerb && hasDeliverableNoun) || IMPERATIVE_PLAN_VERB_RE.test(raw));
  const isIrreversibleExternal = IRREVERSIBLE_EXTERNAL_RE.test(raw);
  const isResearch =
    RESEARCH_SIGNAL_RE.test(raw) ||
    contested >= 0.55 ||
    input.heuristicMode === 'deep_research' ||
    input.heuristicMode === 'deep_research_all';
  const isConversational = CONVERSATIONAL_SIGNAL_RE.test(raw);
  const userForbadeAsking = ACT_DIRECTLY_OVERRIDE_RE.test(raw);

  let score = 0.2;

  if (isOpenCreation) {
    score += 0.45;
    if (raw.length < 130 && concreteSpecs === 0 && !input.hasAttachments) score += 0.2;
    else if (raw.length < 180 && concreteSpecs <= 1 && !input.hasAttachments) score += 0.1;
  }

  if (isIrreversibleExternal) {
    score += 0.35;
    if (concreteSpecs === 0 && !input.hasAttachments) score += 0.2;
  }

  if (stakes >= 0.65 && concreteSpecs === 0 && input.historyTurns <= 1) score += 0.15;
  if (harm >= 0.55 && concreteSpecs === 0) score += 0.2;

  if (isConcreteLookup && !isIrreversibleExternal) score -= 0.45;
  if (input.hasAttachments) score -= 0.25;
  if (concreteSpecs >= 2) score -= 0.35;
  else if (concreteSpecs === 1) score -= 0.15;
  if (raw.length >= 220) score -= 0.25;
  if (input.historyTurns >= 4) score -= 0.25;
  else if (input.historyTurns >= 2) score -= 0.1;
  if (followUpProb >= 0.6) score -= 0.2;
  if (userForbadeAsking) score -= 0.55;
  if (isConversational) score = 0.05;

  const ambiguityScore = clamp01(score);

  let posture: ExecutionPosture;
  if (isConversational) {
    posture = 'conversational';
  } else if (ambiguityScore >= 0.62) {
    posture = 'clarify_first';
  } else if (isResearch || (multiStep >= 0.65 && !isConcreteLookup)) {
    posture = 'research_then_act';
  } else {
    posture = 'direct_execute';
  }

  const projectName = input.hasProject && input.projectName
    ? String(input.projectName).replace(/\u0000/g, '').trim().slice(0, 60) || null
    : null;
  const inferredGoal = inferGoalPhrase(raw, posture, projectName);

  if (posture === 'conversational') {
    return {
      posture,
      inferredGoal,
      ambiguityScore,
      volatilityBlock: '',
    };
  }

  const directive =
    posture === 'clarify_first'
      ? 'Request is genuinely underspecified/high-leverage: call ask_user ONCE with 1-4 concise batched questions, clear options, and recommendedIndex defaults before executing (never guess key parameters or dump a wall of prose questions).'
      : posture === 'research_then_act'
        ? 'Verify fresh web/workspace evidence first, then execute and deliver the complete result in one pass without passive hand-backs.'
        : 'Intent is clear: execute directly in one turn with zero unnecessary clarifying questions; anticipate the practical deliverable and minimize user steps.';

  const localeNote = input.locale === 'fr-CA' ? ' Respond in natural French (fr-CA).' : '';
  const projectNote = projectName ? ` Project: ${projectName}.` : '';
  const block = `[TURN INTENT]\nPosture: ${posture} (ambiguity=${ambiguityScore}).${projectNote}${localeNote}\nGuidance: ${directive}\n[/TURN INTENT]`;

  return {
    posture,
    inferredGoal,
    ambiguityScore,
    volatilityBlock: block.length <= MAX_VOLATILITY_CHARS ? block : `${block.slice(0, MAX_VOLATILITY_CHARS - 1)}…`,
  };
}
