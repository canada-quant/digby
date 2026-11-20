/**
 * BER + LDAPv3 message encoding against known byte vectors (RFC 4511, X.690).
 *
 * Each vector below is written out by hand from the ASN.1 definitions, octet
 * by octet, so a change to the encoder that a directory would reject shows up
 * as a byte diff here rather than as "invalid credentials" in production.
 */

import {
  BerError,
  decodeInteger,
  encodeInteger,
  encodeLength,
  encodeOctetString,
  readChildren,
  readElement,
} from './ber';
import {
  decodeMessage,
  encodeBindRequest,
  encodeFilter,
  encodeSearchRequest,
  encodeStartTlsRequest,
  encodeUnbindRequest,
  firstString,
  RESULT,
  SCOPE,
  DEREF,
  STARTTLS_OID,
} from './ldap-protocol';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const ascii = (s: string) => Buffer.from(s, 'latin1').toString('hex');

function decodeHex(s: string) {
  const buf = hex(s);
  const el = readElement(buf, 0);
  expect(el).not.toBeNull();
  expect(el!.byteLength).toBe(buf.length);
  return decodeMessage(el!);
}

describe('BER primitives', () => {
  it('encodes lengths in the minimal short and long forms', () => {
    expect(encodeLength(0).toString('hex')).toBe('00');
    expect(encodeLength(127).toString('hex')).toBe('7f');
    expect(encodeLength(128).toString('hex')).toBe('8180');
    expect(encodeLength(200).toString('hex')).toBe('81c8');
    expect(encodeLength(300).toString('hex')).toBe('82012c');
    expect(encodeLength(0x10000).toString('hex')).toBe('83010000');
  });

  it('encodes INTEGERs as minimal two\'s complement and decodes them back', () => {
    const vectors: Array<[number, string]> = [
      [0, '020100'],
      [1, '020101'],
      [127, '02017f'],
      [128, '02020080'],
      [256, '02020100'],
      [-1, '0201ff'],
      [-128, '020180'],
      [-129, '0202ff7f'],
      [2147483647, '02047fffffff'],
    ];
    for (const [n, h] of vectors) {
      expect(encodeInteger(n).toString('hex')).toBe(h);
      expect(decodeInteger(readElement(hex(h))!)).toBe(n);
    }
  });

  it('returns null for an incomplete element instead of guessing', () => {
    expect(readElement(hex('04'))).toBeNull();
    expect(readElement(hex('0405616263'))).toBeNull(); // says 5, has 3
    expect(readElement(hex('0482'))).toBeNull(); // long form, length octets missing
  });

  it('refuses indefinite lengths, oversize length fields, high tags and oversize elements', () => {
    expect(() => readElement(hex('3080'))).toThrow(BerError);
    expect(() => readElement(hex('04850000000001'))).toThrow(/larger than any LDAP message/);
    expect(() => readElement(hex('1f0100'))).toThrow(/high-tag-number/);
    const big = Buffer.concat([hex('048203e8'), Buffer.alloc(1000)]);
    expect(() => readElement(big, 0, 512)).toThrow(/exceeds the 512-byte limit/);
    // The size check fires on the HEADER, before the body has arrived.
    expect(() => readElement(hex('048203e8'), 0, 512)).toThrow(/exceeds/);
  });

  it('rejects trailing garbage inside a constructed value', () => {
    expect(() => readChildren(hex('020101 04'))).toThrow(/truncated/);
  });

  it('encodes OCTET STRINGs as UTF-8', () => {
    expect(encodeOctetString('é').toString('hex')).toBe('0402c3a9');
  });
});

describe('LDAP requests (client → server)', () => {
  it('BindRequest: the anonymous-bind vector seen in every LDAP capture', () => {
    // 30 0c            LDAPMessage
    //   02 01 01       messageID 1
    //   60 07          [APPLICATION 0] BindRequest
    //     02 01 03     version 3
    //     04 00        name ""
    //     80 00        simple ""
    expect(encodeBindRequest(1, '', '').toString('hex')).toBe('300c020101600702010304008000');
  });

  it('BindRequest with a DN and a password', () => {
    const expected =
      '3012' + '020101' + '600d' + '020103' + '0404' + ascii('cn=a') + '8002' + ascii('pw');
    expect(encodeBindRequest(1, 'cn=a', 'pw').toString('hex')).toBe(expected);
  });

  it('SearchRequest with an equality filter, subtree scope and an attribute list', () => {
    const expected =
      '302d' + '020102' + '6328' +
      '0404' + ascii('dc=x') + // baseObject
      '0a0102' + // scope wholeSubtree
      '0a0100' + // derefAliases neverDerefAliases
      '020102' + // sizeLimit 2
      '02010a' + // timeLimit 10
      '010100' + // typesOnly FALSE
      'a309' + '0403' + ascii('uid') + '0402' + ascii('jo') + // (uid=jo)
      '3006' + '0404' + ascii('mail'); // attributes
    const got = encodeSearchRequest(2, {
      baseDn: 'dc=x',
      scope: SCOPE.SUB,
      derefAliases: DEREF.NEVER,
      sizeLimit: 2,
      timeLimit: 10,
      filter: { type: 'equality', attribute: 'uid', value: 'jo' },
      attributes: ['mail'],
    });
    expect(got.toString('hex')).toBe(expected);
  });

  it('an equality filter carries special characters as literal octets (no escaping, no injection)', () => {
    const f = encodeFilter({ type: 'equality', attribute: 'uid', value: '*)(uid=*' });
    expect(f.toString('hex')).toBe('a30f' + '0403' + ascii('uid') + '0408' + ascii('*)(uid=*'));
  });

  it('AND and present filters', () => {
    const f = encodeFilter({
      type: 'and',
      filters: [{ type: 'present', attribute: 'objectClass' }, { type: 'equality', attribute: 'cn', value: 'a' }],
    });
    expect(f.toString('hex')).toBe('a016' + '870b' + ascii('objectClass') + 'a307' + '0402' + ascii('cn') + '0401' + ascii('a'));
  });

  it('UnbindRequest', () => {
    expect(encodeUnbindRequest(3).toString('hex')).toBe('30050201034200');
  });

  it('StartTLS ExtendedRequest', () => {
    expect(STARTTLS_OID).toBe('1.3.6.1.4.1.1466.20037');
    expect(encodeStartTlsRequest(1).toString('hex')).toBe('301d' + '020101' + '7718' + '8016' + ascii(STARTTLS_OID));
  });
});

describe('LDAP responses (server → client)', () => {
  it('BindResponse success', () => {
    const msg = decodeHex('300c 020101 6107 0a0100 0400 0400');
    expect(msg).toEqual({ messageId: 1, type: 'bindResponse', result: { resultCode: 0, matchedDN: '', diagnosticMessage: '' } });
  });

  it('BindResponse invalidCredentials with a diagnostic message', () => {
    const msg = decodeHex('300f 020101 610a 0a0131 0400 0403' + ascii('bad'));
    expect(msg.type).toBe('bindResponse');
    if (msg.type !== 'bindResponse') return;
    expect(msg.result.resultCode).toBe(RESULT.INVALID_CREDENTIALS);
    expect(msg.result.diagnosticMessage).toBe('bad');
  });

  it('SearchResultEntry', () => {
    const msg = decodeHex(
      '3027 020102 6422' +
        '040b' + ascii('uid=jo,dc=x') +
        '3013' + '3011' + '0404' + ascii('mail') + '3109' + '0407' + ascii('jo@x.io'),
    );
    expect(msg.type).toBe('searchEntry');
    if (msg.type !== 'searchEntry') return;
    expect(msg.messageId).toBe(2);
    expect(msg.entry.dn).toBe('uid=jo,dc=x');
    expect(firstString(msg.entry, 'MAIL')).toBe('jo@x.io'); // attribute names are case-insensitive
  });

  it('SearchResultDone success and sizeLimitExceeded', () => {
    const ok = decodeHex('300c 020102 6507 0a0100 0400 0400');
    expect(ok).toMatchObject({ type: 'searchDone', result: { resultCode: 0 } });
    const many = decodeHex('300c 020102 6507 0a0104 0400 0400');
    expect(many).toMatchObject({ type: 'searchDone', result: { resultCode: RESULT.SIZE_LIMIT_EXCEEDED } });
  });

  it('SearchResultDone with a referral', () => {
    const uri = ascii('ldap://other/');
    const msg = decodeHex(`301d 020102 6518 0a010a 0400 0400 a30f 040d${uri}`);
    expect(msg).toMatchObject({ type: 'searchDone', result: { resultCode: RESULT.REFERRAL, referrals: ['ldap://other/'] } });
  });

  it('ExtendedResponse (StartTLS accepted) and the Notice of Disconnection shape', () => {
    const ok = decodeHex('300c 020101 7807 0a0100 0400 0400');
    expect(ok).toMatchObject({ type: 'extendedResponse', messageId: 1, result: { resultCode: 0 } });
    const oid = ascii('1.3.6.1.4.1.1466.20036');
    const notice = decodeHex(`3024 020100 781f 0a0134 0400 0400 8a16${oid}`);
    expect(notice).toMatchObject({ messageId: 0, type: 'extendedResponse', responseName: '1.3.6.1.4.1.1466.20036' });
  });

  it('an unknown operation decodes as unknown, and a malformed one throws', () => {
    expect(decodeHex('3007 020101 7a02 0400')).toEqual({ messageId: 1, type: 'unknown', tag: 0x7a });
    expect(() => decodeHex('3008 020101 6103 0a0100')).toThrow(BerError); // LDAPResult missing fields
  });
});
