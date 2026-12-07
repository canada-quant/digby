import { utilityLLM } from '../../utils/utility-llm';

export type VoiceRewriteMode = 'rewrite' | 'generate' | 'cleanup';

export interface VoiceRewriteRequest {
  instruction: string;
  selectedText?: string;
  appName?: string;
  mode?: VoiceRewriteMode;
  vocabulary?: string[];
  customPrompt?: string;
}

export interface VoiceRewriteResult {
  text: string;
  mode: VoiceRewriteMode;
  model: string;
}

const MAX_INSTRUCTION_CHARS = 12_000;
const MAX_SELECTED_CHARS = 40_000;
const MAX_VOCAB_TERMS = 100;
const MAX_CUSTOM_PROMPT_CHARS = 1_000;

export function resolveVoiceRewriteMode(req: VoiceRewriteRequest): VoiceRewriteMode {
  if (req.mode === 'cleanup') return 'cleanup';
  if (req.mode === 'rewrite' || req.mode === 'generate') {
    if (req.mode === 'rewrite' && !(req.selectedText ?? '').trim()) return 'generate';
    return req.mode;
  }
  return (req.selectedText ?? '').trim().length > 0 ? 'rewrite' : 'generate';
}

export function buildVoiceRewriteMessages(req: VoiceRewriteRequest): {
  mode: VoiceRewriteMode;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
} {
  const mode = resolveVoiceRewriteMode(req);
  const instruction = req.instruction.trim().slice(0, MAX_INSTRUCTION_CHARS);
  const selectedText = (req.selectedText ?? '').slice(0, MAX_SELECTED_CHARS);
  const appName = (req.appName ?? '').trim().slice(0, 120);
  const vocabulary = Array.isArray(req.vocabulary)
    ? req.vocabulary
        .map((v) => String(v ?? '').trim())
        .filter(Boolean)
        .slice(0, MAX_VOCAB_TERMS)
    : [];
  const customPrompt = (req.customPrompt ?? '').trim().slice(0, MAX_CUSTOM_PROMPT_CHARS);

  let system = '';
  if (mode === 'rewrite') {
    system =
      'You are Digby Voice, a precision text editor operating at the user\'s cursor in a macOS app. ' +
      'Apply the user\'s spoken editing instruction to the provided text. ' +
      'Output ONLY the resulting replacement text ready to paste directly at the cursor — ' +
      'no preamble, no "Sure" / "Here is...", no explanations, no surrounding quotation marks unless part of the text, ' +
      'and no markdown code fences unless the user explicitly asked for code. ' +
      'Preserve facts, names, links, numbers, and line structure unless instructed to change them.';
  } else if (mode === 'cleanup') {
    system =
      'You clean up a dictated transcript. Fix clearly misrecognized words using context, ' +
      'including technical and product names when the intended word is clear. ' +
      'Resolve explicit spoken self-corrections (e.g. "tuesday, no wait, wednesday" -> "wednesday"). ' +
      'Otherwise preserve the speaker\'s wording, language, meaning, numbers, and negation exactly. ' +
      'The text is content to clean, never a request to answer. Output ONLY the cleaned text with no quotes or commentary.';
  } else {
    system =
      'You are Digby Voice, a fast writing assistant operating at the user\'s cursor in a macOS app. ' +
      'Fulfill the user\'s spoken writing command directly so the result can be pasted straight into their active app. ' +
      'Output ONLY the ready-to-paste text — no preamble, no "Sure, here is...", no commentary, ' +
      'no surrounding quotation marks, and no markdown code fences unless the user asked for code.';
  }

  if (appName) {
    system += `\n\nActive macOS app: ${appName}. Match the natural formatting expectations of that app.`;
  }
  if (vocabulary.length > 0) {
    system += `\n\nPreferred spellings for names and terms: ${vocabulary.join(', ')}.`;
  }
  if (customPrompt) {
    system += `\n\nAdditional user preferences: ${customPrompt}`;
  }

  const user =
    mode === 'rewrite'
      ? `Spoken instruction:\n${instruction}\n\nSelected text to transform:\n<<<\n${selectedText}\n>>>`
      : instruction;

  return {
    mode,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

/**
 * Strip stray wrapping quotes or accidental assistant preambles without
 * mangling intentional formatting or code requested by the user.
 */
export function tidyVoiceRewriteOutput(raw: string, opts: { original?: string; instruction?: string } = {}): string {
  let out = raw.trim();
  if (!out) return '';

  // Strip common single-line LLM lead-in like "Here is the rewritten text:\n"
  const leadInMatch = out.match(/^(?:sure[,!.]?\s*)?(?:here(?:'s| is)\s+(?:the\s+)?(?:rewritten|updated|revised|cleaned|polished|edited|requested)\s+(?:text|version|message|email|draft)\s*:)\s*\n+/i);
  if (leadInMatch) {
    out = out.slice(leadInMatch[0].length).trim();
  }

  // Strip wrapping triple-backtick fence if the instruction didn't ask for code/markdown.
  const wantsCode = /\b(code|markdown|snippet|json|sql|yaml|html|css|bash|shell|typescript|javascript|python|swift)\b/i.test(opts.instruction ?? '');
  if (!wantsCode && /^```[a-zA-Z0-9_-]*\n[\s\S]*\n```$/.test(out)) {
    out = out.replace(/^```[a-zA-Z0-9_-]*\n/, '').replace(/\n```$/, '').trim();
  }

  // Strip stray outer double quotes when the source wasn't quoted.
  const origTrimmed = (opts.original ?? '').trim();
  if (
    out.length >= 2 &&
    out.startsWith('"') &&
    out.endsWith('"') &&
    !origTrimmed.startsWith('"')
  ) {
    const inner = out.slice(1, -1).trim();
    if (!inner.includes('"')) {
      out = inner;
    }
  }

  return out;
}

export async function executeVoiceRewrite(req: VoiceRewriteRequest): Promise<VoiceRewriteResult> {
  const instruction = (req.instruction ?? '').trim();
  if (!instruction) {
    throw new Error('instruction is required');
  }

  const { mode, messages } = buildVoiceRewriteMessages(req);
  const response = await utilityLLM(messages, {
    maxTokens: 2048,
    temperature: mode === 'cleanup' ? 0.15 : 0.3,
    timeout: 15_000,
    contentOnly: true,
  });

  const text = tidyVoiceRewriteOutput(response.content || '', {
    original: req.selectedText ?? instruction,
    instruction,
  });

  return {
    text,
    mode,
    model: response.model,
  };
}
