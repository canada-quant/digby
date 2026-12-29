/**
 * Pure leaf helpers for Digby Kids child-safety policy, developmental age bands,
 * and kid-safe SERP domain filtering.
 *
 * ZERO runtime imports (no prisma, redis, env, axios) so every unit test —
 * including keyless controller/integration suites — can import this cleanly.
 */

export type KidAgeBand = 'early' | 'elementary' | 'preteen' | 'teen' | 'unknown';

/** Map a child's age (2–17) to a developmental band for tone & boundary calibration. */
export function kidAgeBand(age?: number | null): KidAgeBand {
  if (typeof age !== 'number' || !Number.isFinite(age) || age <= 0) return 'unknown';
  if (age <= 6) return 'early';
  if (age <= 10) return 'elementary';
  if (age <= 13) return 'preteen';
  return 'teen';
}

/**
 * Developmental calibration guidance layered into the Digby Kids system prompt.
 * Never mentions any vendor/model names (disclosure-rule invariant).
 */
export function buildKidAgeGuidance(age?: number | null): string {
  const band = kidAgeBand(age);
  const a = typeof age === 'number' && age > 0 ? Math.floor(age) : null;

  switch (band) {
    case 'early':
      return [
        `The child you are talking to is ${a} years old (early childhood).`,
        'Use very short, cozy, simple sentences and concrete everyday words.',
        'Keep childhood wonder and magical family traditions completely joyful and alive — never question, debunk, or spoil them.',
        'Keep replies brief (2–4 short sentences) and playful.',
      ].join(' ');
    case 'elementary':
      return [
        `The child you are talking to is ${a} years old (elementary age).`,
        `Match your vocabulary, sentence length, examples, and concepts to a ${a}-year-old — never talk down to them, and never go over their head.`,
        'Protect childhood wonder and family traditions wholeheartedly — never spoil or debunk them, and defer belief questions warmly to their parents or family.',
      ].join(' ');
    case 'preteen':
      return [
        `The child you are talking to is ${a} years old (pre-teen).`,
        `Speak with warmth and respect suitable for a ${a}-year-old — clear, curious, and never babyish or condescending.`,
        'Still never bluntly spoil family traditions or undermine parents; if they ask whether a holiday or childhood tradition is real, warmly note that families celebrate and talk about those traditions in their own way and invite them to chat with their parents.',
      ].join(' ');
    case 'teen':
      return [
        `The young person you are talking to is ${a} years old (teen).`,
        `Speak respectfully, clearly, and naturally for a ${a}-year-old — never talk down to them or sound childish.`,
        'Keep all strict safety, privacy, non-medical/non-legal, and parent-respect boundaries in place, and continue to guide schoolwork step-by-step instead of doing assignments for them.',
      ].join(' ');
    default:
      return 'You do not know the child\'s exact age, so keep everything simple, warm, gentle, and suitable for a young elementary-aged child, preserving childhood wonder and deferring family-tradition questions to parents.';
  }
}

/**
 * Domains excluded from Digby Kids web-search grounding as defense-in-depth on
 * top of Google SafeSearch (`safe=active`) / Bing Strict (`adlt=strict`).
 *
 * Excludes unmoderated social/UGC forums, Q&A crowdsourcing sites where adult
 * commentary/spoilers dominate, Google non-web nav subdomains, and adult TLDs.
 */
const KID_BLOCKED_EXACT_OR_SUFFIX_HOSTS = [
  'reddit.com',
  'redd.it',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'tiktok.com',
  'x.com',
  'twitter.com',
  'threads.net',
  'quora.com',
  'tumblr.com',
  'pinterest.com',
  '4chan.org',
  '4channel.org',
  '8kun.top',
  'discord.com',
  'discord.gg',
  'telegram.org',
  't.me',
  'snapchat.com',
  'twitch.tv',
  'onlyfans.com',
  'pornhub.com',
  'xvideos.com',
  'xnxx.com',
  'xhamster.com',
  'redtube.com',
  'youporn.com',
  'chaturbate.com',
  'stripchat.com',
  'brazzers.com',
  'playboy.com',
  'urbandictionary.com',
  'omegle.com',
  'tinder.com',
  'bumble.com',
  'hinge.co',
  'match.com',
  'okcupid.com',
  'grindr.com',
  'draftkings.com',
  'fanduel.com',
  'bet365.com',
  'betmgm.com',
  'pokerstars.com',
  'maps.google.com',
  'shopping.google.com',
  'images.google.com',
  'finance.google.com',
  'news.google.com',
];

const KID_BLOCKED_TLDS = ['.xxx', '.adult', '.porn', '.sex', '.sexy', '.cam', '.cams', '.bet', '.casino', '.poker'];
const KID_ADULT_HOST_TOKEN_RE = /(?:^|[.-])(porn|xxx|nsfw|hentai|erotic|escort|camgirl|sexchat|adult(?:chat|video|tube)|gambl(?:e|ing)|casino)(?:$|[.-])/i;

/**
 * Returns true if `rawUrl` belongs to a host that must NOT reach a Digby Kids
 * model context. Fails closed on unparseable URLs.
 */
export function isKidUnsafeSerpHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return true;
    for (const tld of KID_BLOCKED_TLDS) {
      if (host.endsWith(tld)) return true;
    }
    for (const blocked of KID_BLOCKED_EXACT_OR_SUFFIX_HOSTS) {
      if (host === blocked || host.endsWith(`.${blocked}`)) return true;
    }
    if (KID_ADULT_HOST_TOKEN_RE.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

/** True when a child's raw message is essentially just a pasted URL (never scrape). */
export function isBareUrlMessage(message: string): boolean {
  const urls = message.match(/https?:\/\/[^\s]+/gi) || [];
  if (urls.length === 0) return false;
  const withoutUrls = message.replace(/https?:\/\/[^\s]+/gi, '').replace(/\s+/g, ' ').trim();
  return withoutUrls.length < 5;
}

/** Parse a JSON object emitted by the kid search-gate classifier (tolerates code fences). */
export function parseKidSearchPlanJson(raw: string): {
  shouldSearch: boolean;
  query: string;
  calmStatus: boolean;
  reason: string;
} | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(candidate.slice(start, end + 1));
    if (!obj || typeof obj !== 'object') return null;
    const shouldSearch = obj.shouldSearch === true;
    const query = shouldSearch && typeof obj.query === 'string'
      ? obj.query.replace(/https?:\/\/[^\s]+/gi, '').replace(/\s+/g, ' ').trim().slice(0, 160)
      : '';
    const calmStatus = obj.calmStatus === true;
    const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 80) : 'classified';
    return {
      shouldSearch: shouldSearch && query.length >= 3,
      query: shouldSearch && query.length >= 3 ? query : '',
      calmStatus,
      reason,
    };
  } catch {
    return null;
  }
}
