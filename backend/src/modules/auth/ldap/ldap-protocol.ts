/**
 * LDAPv3 messages (RFC 4511) — exactly the operations directory sign-in uses:
 *
 *   BindRequest (simple)      [APPLICATION 0]   → BindResponse [APPLICATION 1]
 *   UnbindRequest             [APPLICATION 2]
 *   SearchRequest             [APPLICATION 3]   → SearchResultEntry [4],
 *                                                 SearchResultReference [19],
 *                                                 SearchResultDone [5]
 *   ExtendedRequest StartTLS  [APPLICATION 23]  → ExtendedResponse [24]
 *
 * Filters are BUILT AS BER, never parsed from a string. A user-typed name is an
 * equalityMatch assertion VALUE (raw octets), so `*`, `(`, `)` and `\` in it
 * are literal characters by construction: there is no string for a hostile name
 * to break out of. ldap-escape.ts provides RFC 4515 escaping for the places a
 * filter is RENDERED (logs, diagnostics, docs), not for building one.
 *
 * Anything else a server sends (an intermediate response, an unknown
 * application tag) decodes to { type: 'unknown' } and the client treats it as a
 * protocol error rather than guessing.
 */

import {
  BER_ENUMERATED,
  BER_INTEGER,
  BER_OCTET_STRING,
  BER_SEQUENCE,
  BER_SET,
  BerElement,
  BerError,
  decodeInteger,
  decodeString,
  encodeBoolean,
  encodeEnumerated,
  encodeInteger,
  encodeNull,
  encodeOctetString,
  encodeSequence,
  encodeSet,
  expectTag,
  readChildren,
} from './ber';

export const OP = {
  BIND_REQUEST: 0x60,
  BIND_RESPONSE: 0x61,
  UNBIND_REQUEST: 0x42,
  SEARCH_REQUEST: 0x63,
  SEARCH_RESULT_ENTRY: 0x64,
  SEARCH_RESULT_DONE: 0x65,
  SEARCH_RESULT_REFERENCE: 0x73,
  EXTENDED_REQUEST: 0x77,
  EXTENDED_RESPONSE: 0x78,
} as const;

const AUTH_SIMPLE = 0x80; // [0] OCTET STRING, primitive
const FILTER_AND = 0xa0; // [0] SET OF Filter
const FILTER_EQUALITY = 0xa3; // [3] AttributeValueAssertion
const FILTER_PRESENT = 0x87; // [7] AttributeDescription, primitive
const EXT_REQUEST_NAME = 0x80; // [0] LDAPOID
const EXT_RESPONSE_NAME = 0x8a; // [10] LDAPOID
const EXT_RESPONSE_VALUE = 0x8b; // [11] OCTET STRING
const REFERRAL = 0xa3; // [3] Referral, inside an LDAPResult

export const RESULT = {
  SUCCESS: 0,
  OPERATIONS_ERROR: 1,
  PROTOCOL_ERROR: 2,
  TIME_LIMIT_EXCEEDED: 3,
  SIZE_LIMIT_EXCEEDED: 4,
  REFERRAL: 10,
  NO_SUCH_OBJECT: 32,
  INVALID_DN_SYNTAX: 34,
  INAPPROPRIATE_AUTHENTICATION: 48,
  INVALID_CREDENTIALS: 49,
  INSUFFICIENT_ACCESS_RIGHTS: 50,
  BUSY: 51,
  UNAVAILABLE: 52,
  UNWILLING_TO_PERFORM: 53,
} as const;

export const STARTTLS_OID = '1.3.6.1.4.1.1466.20037';
export const NOTICE_OF_DISCONNECTION_OID = '1.3.6.1.4.1.1466.20036';

export const SCOPE = { BASE: 0, ONE: 1, SUB: 2 } as const;
export const DEREF = { NEVER: 0, SEARCHING: 1, FINDING: 2, ALWAYS: 3 } as const;

export type LdapFilter =
  | { type: 'equality'; attribute: string; value: string | Buffer }
  | { type: 'present'; attribute: string }
  | { type: 'and'; filters: LdapFilter[] };

export interface SearchParams {
  baseDn: string;
  scope: number;
  derefAliases?: number;
  sizeLimit?: number;
  timeLimit?: number;
  typesOnly?: boolean;
  filter: LdapFilter;
  attributes?: string[];
}

export interface LdapResult {
  resultCode: number;
  matchedDN: string;
  diagnosticMessage: string;
  referrals?: string[];
}

export interface LdapEntry {
  dn: string;
  /** Attribute descriptions exactly as the server sent them, with raw values. */
  attributes: Array<{ type: string; values: Buffer[] }>;
}

export type LdapMessage =
  | { messageId: number; type: 'bindResponse'; result: LdapResult }
  | { messageId: number; type: 'searchEntry'; entry: LdapEntry }
  | { messageId: number; type: 'searchReference'; uris: string[] }
  | { messageId: number; type: 'searchDone'; result: LdapResult }
  | { messageId: number; type: 'extendedResponse'; result: LdapResult; responseName?: string; responseValue?: Buffer }
  | { messageId: number; type: 'unknown'; tag: number };

// ── Encoding ────────────────────────────────────────────────────────────────

/** LDAPMessage ::= SEQUENCE { messageID, protocolOp } (no controls are sent). */
export function encodeMessage(messageId: number, protocolOp: Buffer): Buffer {
  if (!Number.isInteger(messageId) || messageId < 0 || messageId > 2147483647) {
    throw new BerError(`messageID ${messageId} is out of range`);
  }
  return encodeSequence([encodeInteger(messageId), protocolOp]);
}

export function encodeFilter(filter: LdapFilter): Buffer {
  switch (filter.type) {
    case 'equality':
      return encodeSequence(
        [encodeOctetString(filter.attribute), encodeOctetString(filter.value)],
        FILTER_EQUALITY,
      );
    case 'present':
      return encodeOctetString(filter.attribute, FILTER_PRESENT);
    case 'and':
      if (filter.filters.length === 0) throw new BerError('an AND filter needs at least one component');
      return encodeSet(filter.filters.map(encodeFilter), FILTER_AND);
    default:
      throw new BerError('unsupported filter');
  }
}

/** A simple bind. The caller guarantees `password` is non-empty for a user bind. */
export function encodeBindRequest(messageId: number, dn: string, password: string | Buffer): Buffer {
  return encodeMessage(
    messageId,
    encodeSequence(
      [encodeInteger(3), encodeOctetString(dn), encodeOctetString(password, AUTH_SIMPLE)],
      OP.BIND_REQUEST,
    ),
  );
}

export function encodeUnbindRequest(messageId: number): Buffer {
  return encodeMessage(messageId, encodeNull(OP.UNBIND_REQUEST));
}

export function encodeSearchRequest(messageId: number, p: SearchParams): Buffer {
  return encodeMessage(
    messageId,
    encodeSequence(
      [
        encodeOctetString(p.baseDn),
        encodeEnumerated(p.scope),
        encodeEnumerated(p.derefAliases ?? DEREF.NEVER),
        encodeInteger(p.sizeLimit ?? 0),
        encodeInteger(p.timeLimit ?? 0),
        encodeBoolean(p.typesOnly ?? false),
        encodeFilter(p.filter),
        encodeSequence((p.attributes ?? []).map((a) => encodeOctetString(a))),
      ],
      OP.SEARCH_REQUEST,
    ),
  );
}

export function encodeStartTlsRequest(messageId: number): Buffer {
  return encodeMessage(
    messageId,
    encodeSequence([encodeOctetString(STARTTLS_OID, EXT_REQUEST_NAME)], OP.EXTENDED_REQUEST),
  );
}

// ── Decoding ────────────────────────────────────────────────────────────────

/** LDAPResult components (resultCode, matchedDN, diagnosticMessage, referral?). */
function decodeResult(children: BerElement[]): LdapResult {
  const code = expectTag(children[0], BER_ENUMERATED, 'resultCode');
  const matched = expectTag(children[1], BER_OCTET_STRING, 'matchedDN');
  const diag = expectTag(children[2], BER_OCTET_STRING, 'diagnosticMessage');
  const result: LdapResult = {
    resultCode: decodeInteger(code),
    matchedDN: decodeString(matched),
    diagnosticMessage: decodeString(diag),
  };
  const ref = children.slice(3).find((c) => c.tag === REFERRAL);
  if (ref) result.referrals = readChildren(ref.value).map(decodeString);
  return result;
}

function decodeEntry(op: BerElement): LdapEntry {
  const [name, attrs] = readChildren(op.value);
  const dn = decodeString(expectTag(name, BER_OCTET_STRING, 'objectName'));
  const attributes = readChildren(expectTag(attrs, BER_SEQUENCE, 'attributes').value).map((pa) => {
    const [type, vals] = readChildren(expectTag(pa, BER_SEQUENCE, 'PartialAttribute').value);
    return {
      type: decodeString(expectTag(type, BER_OCTET_STRING, 'attribute type')),
      values: readChildren(expectTag(vals, BER_SET, 'attribute values').value).map((v) =>
        Buffer.from(expectTag(v, BER_OCTET_STRING, 'attribute value').value),
      ),
    };
  });
  return { dn, attributes };
}

/** One complete LDAPMessage element → a typed message. Throws BerError when malformed. */
export function decodeMessage(el: BerElement): LdapMessage {
  expectTag(el, BER_SEQUENCE, 'LDAPMessage');
  const [idEl, op] = readChildren(el.value);
  const messageId = decodeInteger(expectTag(idEl, BER_INTEGER, 'messageID'));
  if (!op) throw new BerError('LDAPMessage without a protocolOp');

  switch (op.tag) {
    case OP.BIND_RESPONSE:
      return { messageId, type: 'bindResponse', result: decodeResult(readChildren(op.value)) };
    case OP.SEARCH_RESULT_DONE:
      return { messageId, type: 'searchDone', result: decodeResult(readChildren(op.value)) };
    case OP.SEARCH_RESULT_ENTRY:
      return { messageId, type: 'searchEntry', entry: decodeEntry(op) };
    case OP.SEARCH_RESULT_REFERENCE:
      return { messageId, type: 'searchReference', uris: readChildren(op.value).map(decodeString) };
    case OP.EXTENDED_RESPONSE: {
      const children = readChildren(op.value);
      const msg: LdapMessage = { messageId, type: 'extendedResponse', result: decodeResult(children) };
      for (const c of children.slice(3)) {
        if (c.tag === EXT_RESPONSE_NAME) msg.responseName = decodeString(c);
        if (c.tag === EXT_RESPONSE_VALUE) msg.responseValue = Buffer.from(c.value);
      }
      return msg;
    }
    default:
      return { messageId, type: 'unknown', tag: op.tag };
  }
}

/** Case-insensitive attribute lookup (attribute descriptions are case-insensitive, RFC 4512 §2.5). */
export function attributeValues(entry: LdapEntry, name: string): Buffer[] {
  const want = name.toLowerCase();
  const found = entry.attributes.find((a) => a.type.toLowerCase() === want);
  return found ? found.values : [];
}

/** The first value of an attribute as UTF-8, trimmed, or null. */
export function firstString(entry: LdapEntry, name: string): string | null {
  const v = attributeValues(entry, name)[0];
  if (!v) return null;
  const s = v.toString('utf8').trim();
  return s ? s : null;
}
