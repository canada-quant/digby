/**
 * RFC 4515 filter escaping and RFC 4514 DN handling.
 *
 * The filter half matters for every RENDERED filter (logs, diagnostics, the
 * docs' ldapsearch lines — the client itself builds filters as BER). The DN half
 * decides group membership, so "fails closed" is pinned as hard as "parses".
 */

import {
  LdapDnError,
  dnEquals,
  equalityFilterString,
  escapeDnValue,
  escapeFilterValue,
  isValidAttributeName,
  isValidDn,
  normalizeDn,
  parseDn,
} from './ldap-escape';

describe('RFC 4515 filter value escaping', () => {
  it('escapes the five characters the RFC requires: * ( ) \\ NUL', () => {
    expect(escapeFilterValue('*')).toBe('\\2a');
    expect(escapeFilterValue('(')).toBe('\\28');
    expect(escapeFilterValue(')')).toBe('\\29');
    expect(escapeFilterValue('\\')).toBe('\\5c');
    expect(escapeFilterValue('\u0000')).toBe('\\00');
    expect(escapeFilterValue('a*b(c)d\\e\u0000f')).toBe('a\\2ab\\28c\\29d\\5ce\\00f');
  });

  it('reproduces the RFC 4515 §4 examples', () => {
    expect(`(cn=${escapeFilterValue('Parens R Us (for all your parenthetical needs)')})`)
      .toBe('(cn=Parens R Us \\28for all your parenthetical needs\\29)');
    expect(`(o=${escapeFilterValue('Univ*of America')})`).toBe('(o=Univ\\2aof America)');
    expect(`(filename=${escapeFilterValue('C:\\MyFile')})`).toBe('(filename=C:\\5cMyFile)');
    expect(`(bin=${escapeFilterValue(Buffer.from([0, 0, 0, 4]))})`).toBe('(bin=\\00\\00\\00\\04)');
  });

  it('keeps valid UTF-8, escapes control characters and invalid bytes', () => {
    expect(escapeFilterValue('Lučić')).toBe('Lučić');
    expect(escapeFilterValue('a\nb\r\u007f')).toBe('a\\0ab\\0d\\7f');
    expect(escapeFilterValue(Buffer.from([0x61, 0xff, 0xc3]))).toBe('a\\ff\\c3');
  });

  it('a classic injection payload stays one literal value', () => {
    const rendered = equalityFilterString('uid', 'admin)(|(uid=*');
    expect(rendered).toBe('(uid=admin\\29\\28|\\28uid=\\2a)');
    // Exactly one unescaped "(" and one unescaped ")": the outer pair.
    expect(rendered.replace(/\\[0-9a-f]{2}/g, '').match(/[()]/g)).toEqual(['(', ')']);
  });

  it('refuses an attribute name that is not a descr or numericoid', () => {
    expect(isValidAttributeName('sAMAccountName')).toBe(true);
    expect(isValidAttributeName('2.5.4.3')).toBe(true);
    expect(isValidAttributeName('uid)(objectClass=*')).toBe(false);
    expect(isValidAttributeName('uid;binary')).toBe(false);
    expect(() => equalityFilterString('cn=*', 'x')).toThrow(LdapDnError);
  });
});

describe('RFC 4514 DN value escaping', () => {
  it('escapes the special characters anywhere in a value', () => {
    expect(escapeDnValue('a,b+c"d\\e<f>g;h=i')).toBe('a\\,b\\+c\\"d\\\\e\\<f\\>g\\;h\\=i');
  });

  it('escapes a leading space or #, a trailing space, and NUL', () => {
    expect(escapeDnValue(' lead')).toBe('\\ lead');
    expect(escapeDnValue('#lead')).toBe('\\#lead');
    expect(escapeDnValue('mid#dle')).toBe('mid#dle');
    expect(escapeDnValue('trail ')).toBe('trail\\ ');
    expect(escapeDnValue('a\u0000b')).toBe('a\\00b');
  });

  it('an escaped value round-trips through the parser as ONE value', () => {
    const nasty = 'Doe, John+admin=x\\';
    const dn = `cn=${escapeDnValue(nasty)},dc=example,dc=com`;
    const parsed = parseDn(dn);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual([{ type: 'cn', value: nasty }]);
  });
});

describe('RFC 4514 DN parsing and comparison', () => {
  it('parses RDNs, multi-valued RDNs, escapes and hex pairs', () => {
    expect(parseDn('uid=jo,ou=people,dc=example,dc=com')).toEqual([
      [{ type: 'uid', value: 'jo' }],
      [{ type: 'ou', value: 'people' }],
      [{ type: 'dc', value: 'example' }],
      [{ type: 'dc', value: 'com' }],
    ]);
    expect(parseDn('cn=a+uid=b,dc=x')[0]).toEqual([{ type: 'cn', value: 'a' }, { type: 'uid', value: 'b' }]);
    expect(parseDn('cn=Doe\\, John,dc=x')[0][0].value).toBe('Doe, John');
    expect(parseDn('cn=\\44oe,dc=x')[0][0].value).toBe('Doe');
    expect(parseDn('cn=Lu\\C4\\8Di\\C4\\87,dc=x')[0][0].value).toBe('Lučić');
    expect(parseDn('cn=#04024869,dc=x')[0][0]).toEqual({ type: 'cn', value: '04024869', hex: true });
    expect(parseDn('')).toEqual([]);
  });

  it('accepts the optional whitespace older servers emit', () => {
    expect(normalizeDn('CN=Digby Admins, OU=Groups , DC=corp,DC=example'))
      .toBe('cn=digby admins,ou=groups,dc=corp,dc=example');
  });

  it('refuses malformed DNs', () => {
    for (const bad of ['cn=a,', '=a', 'cna', 'cn=a"b', 'cn=a\\zz', 'cn=a<b', 'c n=a', 'cn=#abc', 'cn=a\u0000']) {
      expect(() => parseDn(bad)).toThrow(LdapDnError);
      expect(isValidDn(bad)).toBe(false);
    }
  });

  it('compares case- and whitespace-insensitively, ordering multi-valued RDNs', () => {
    expect(dnEquals('CN=Digby Admins,OU=Groups,DC=corp,DC=example', 'cn=digby admins,ou=groups,dc=corp,dc=example')).toBe(true);
    expect(dnEquals('cn=a+uid=b,dc=x', 'UID=B+CN=A,DC=X')).toBe(true);
    expect(dnEquals('cn=Doe\\, John,dc=x', 'cn=doe\\2C john,dc=x')).toBe(true);
    expect(dnEquals('cn=admins,dc=x', 'cn=admins2,dc=x')).toBe(false);
    expect(dnEquals('cn=admins,dc=x', 'cn=admins,dc=x,dc=y')).toBe(false);
  });

  it('fails closed: an unparseable or empty DN equals nothing, not even itself', () => {
    expect(dnEquals('cn=a"b', 'cn=a"b')).toBe(false);
    expect(dnEquals('', '')).toBe(false);
  });

  it('keeps an escaped leading # distinct from the #hexstring form', () => {
    expect(dnEquals('cn=\\#abcd,dc=x', 'cn=#abcd,dc=x')).toBe(false);
  });
});
