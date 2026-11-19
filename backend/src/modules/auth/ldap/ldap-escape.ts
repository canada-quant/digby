/**
 * LDAP string escaping and DN handling.
 *
 *   RFC 4515 — search filter string representation. The client never BUILDS a
 *   filter from a string (ldap-protocol.ts encodes filters as BER, so a typed
 *   name is an assertion value, not syntax). Escaping is for every place a
 *   filter is RENDERED: log lines, diagnostics, the docs' ldapsearch commands.
 *   A rendered filter that an operator pastes into ldapsearch must mean the
 *   same thing the client sent, so it is escaped exactly as the RFC says.
 *
 *   RFC 4514 — distinguished names. DNs come from two places: the operator's
 *   configuration (search base, group DNs) and the server (an entry's DN, its
 *   memberOf values). Group membership compares them, so both sides are parsed
 *   and normalized before comparison — "CN=Admins, OU=Groups,DC=corp" and
 *   "cn=admins,ou=groups,dc=corp" name the same group. A DN the parser cannot
 *   read never compares equal to anything (fail closed).
 */

export class LdapDnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LdapDnError';
  }
}

const hex2 = (byte: number) => byte.toString(16).padStart(2, '0');

// ── RFC 4515 ────────────────────────────────────────────────────────────────

/**
 * Escape an assertion value for a string filter.
 *
 * The RFC requires `*` `(` `)` `\` and NUL to be written as `\XX`. Control
 * characters (other C0 bytes and DEL) are escaped too — the RFC allows escaping
 * any octet, and a raw newline in a rendered filter is a log-injection vector.
 * Multi-byte UTF-8 passes through unchanged, as the RFC's UTFMB production
 * allows.
 */
export function escapeFilterValue(value: string | Buffer): string {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x2a || b === 0x28 || b === 0x29 || b === 0x5c || b < 0x20 || b === 0x7f) {
      out += `\\${hex2(b)}`;
      i++;
    } else if (b < 0x80) {
      out += String.fromCharCode(b);
      i++;
    } else {
      // Copy one whole UTF-8 sequence; an invalid lead or truncated sequence is
      // escaped byte by byte rather than turned into U+FFFD.
      const len = b >= 0xf0 && b < 0xf8 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 && b < 0xe0 ? 2 : 0;
      const seq = len ? bytes.subarray(i, i + len) : null;
      const valid = !!seq && seq.length === len && [...seq.subarray(1)].every((c) => (c & 0xc0) === 0x80);
      if (valid && seq) {
        out += seq.toString('utf8');
        i += len;
      } else {
        out += `\\${hex2(b)}`;
        i++;
      }
    }
  }
  return out;
}

/** An attribute description we are willing to send: descr or numericoid, no options. */
export function isValidAttributeName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name) || /^\d+(\.\d+)+$/.test(name);
}

/** `(attr=value)` with the value escaped — for display only; see the header. */
export function equalityFilterString(attribute: string, value: string | Buffer): string {
  if (!isValidAttributeName(attribute)) throw new LdapDnError(`not an attribute name: ${attribute}`);
  return `(${attribute}=${escapeFilterValue(value)})`;
}

// ── RFC 4514 ────────────────────────────────────────────────────────────────

/**
 * Escape one attribute VALUE for use in a DN string.
 *
 * RFC 4514 §2.4: `"` `+` `,` `;` `<` `>` `\` anywhere, a leading space or `#`,
 * a trailing space, and NUL. `=` is escaped as well (allowed, and it keeps a
 * hand-built DN unambiguous to every parser).
 */
export function escapeDnValue(value: string): string {
  let out = '';
  const chars = [...value];
  chars.forEach((ch, idx) => {
    if (ch === '\u0000') out += '\\00';
    else if ('"+,;<>\\='.includes(ch)) out += `\\${ch}`;
    else if (idx === 0 && (ch === ' ' || ch === '#')) out += `\\${ch}`;
    else if (idx === chars.length - 1 && ch === ' ') out += '\\ ';
    else out += ch;
  });
  return out;
}

export interface RdnComponent {
  type: string;
  /** The decoded value, or for a `#hexstring` value its lowercase hex digits. */
  value: string;
  /** True for the `#hexstring` (BER-encoded) form. */
  hex?: boolean;
}
export type ParsedDn = RdnComponent[][];

const isHex = (c: string | undefined) => !!c && /^[0-9A-Fa-f]$/.test(c);

/**
 * Parse a DN string into RDNs (outer array, leftmost first) of attribute/value
 * pairs (inner array; more than one for a multi-valued `a=1+b=2` RDN).
 *
 * Accepts the RFC 4514 form plus the whitespace around separators that RFC
 * 1779-era servers still emit. Hex-pair escapes are decoded as UTF-8; a `#hex`
 * value (BER-encoded) is kept as its lowercase hex string. Anything else that is
 * malformed throws LdapDnError — the caller treats that as "matches nothing".
 */
export function parseDn(dn: string): ParsedDn {
  if (typeof dn !== 'string') throw new LdapDnError('DN must be a string');
  if (dn.length > 4096) throw new LdapDnError('DN is too long');
  const s = dn;
  if (s.trim() === '') return [];

  const rdns: ParsedDn = [];
  let rdn: RdnComponent[] = [];
  let i = 0;

  const skipSpaces = () => {
    while (s[i] === ' ') i++;
  };

  for (;;) {
    skipSpaces();
    // attributeType
    const typeStart = i;
    while (i < s.length && s[i] !== '=' && s[i] !== ',' && s[i] !== '+' && s[i] !== ';') i++;
    const type = s.slice(typeStart, i).trim();
    if (s[i] !== '=') throw new LdapDnError(`missing '=' after "${type}"`);
    if (!isValidAttributeName(type) && !/^(oid\.)?\d+(\.\d+)+$/i.test(type)) {
      throw new LdapDnError(`invalid attribute type "${type}"`);
    }
    i++; // '='
    skipSpaces();

    let value = '';
    let hex = false;
    if (s[i] === '#') {
      // hexstring form: keep the BER encoding as lowercase hex.
      i++;
      const hexStart = i;
      while (isHex(s[i])) i++;
      const digits = s.slice(hexStart, i);
      if (digits.length === 0 || digits.length % 2 !== 0) throw new LdapDnError('malformed #hexstring value');
      value = digits.toLowerCase();
      hex = true;
      skipSpaces();
    } else {
      const bytes: number[] = [];
      let pendingSpaces = 0; // unescaped spaces, dropped if they turn out to be trailing
      while (i < s.length && s[i] !== ',' && s[i] !== '+' && s[i] !== ';') {
        const ch = s[i];
        if (ch === '\\') {
          for (; pendingSpaces > 0; pendingSpaces--) bytes.push(0x20);
          const next = s[i + 1];
          if (isHex(next) && isHex(s[i + 2])) {
            bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
            i += 3;
          } else if (next !== undefined && ' "#+,;<=>\\'.includes(next)) {
            bytes.push(next.charCodeAt(0));
            i += 2;
          } else {
            throw new LdapDnError('invalid escape in DN value');
          }
        } else if (ch === ' ') {
          pendingSpaces++;
          i++;
        } else if (ch === '"' || ch === '<' || ch === '>' || ch === '\u0000') {
          throw new LdapDnError(`unescaped '${ch === '\u0000' ? 'NUL' : ch}' in DN value`);
        } else {
          for (; pendingSpaces > 0; pendingSpaces--) bytes.push(0x20);
          for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
          i++;
        }
      }
      const buf = Buffer.from(bytes);
      value = buf.toString('utf8');
      if (!Buffer.from(value, 'utf8').equals(buf)) throw new LdapDnError('DN value is not valid UTF-8');
    }

    rdn.push(hex ? { type, value, hex } : { type, value });
    if (i >= s.length) {
      rdns.push(rdn);
      break;
    }
    const sep = s[i];
    i++;
    if (sep === '+') continue;
    rdns.push(rdn);
    rdn = [];
    if (i >= s.length) throw new LdapDnError('DN ends with a separator');
  }
  return rdns;
}

/**
 * A canonical string for comparison: types lowercased, values lowercased (the
 * naming attributes directories use — cn, ou, dc, uid, o, c — all compare
 * case-insensitively), multi-valued RDN parts sorted, every value re-escaped,
 * no optional whitespace.
 */
export function normalizeDn(dn: string): string {
  return parseDn(dn)
    .map((rdn) =>
      rdn
        .map(({ type, value, hex }) => {
          const t = type.toLowerCase().replace(/^oid\./, '');
          const v = hex ? `#${value}` : escapeDnValue(value.toLowerCase());
          return `${t}=${v}`;
        })
        .sort()
        .join('+'),
    )
    .join(',');
}

/** True only when both DNs parse and normalize to the same string. */
export function dnEquals(a: string, b: string): boolean {
  try {
    const na = normalizeDn(a);
    return na.length > 0 && na === normalizeDn(b);
  } catch {
    return false;
  }
}

/** True when `dn` is a valid, non-empty DN. */
export function isValidDn(dn: string): boolean {
  try {
    return parseDn(dn).length > 0;
  } catch {
    return false;
  }
}
