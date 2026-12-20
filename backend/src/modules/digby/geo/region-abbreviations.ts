/**
 * Common US-state + Canadian-province abbreviations → full names, so a
 * "Vancouver, BC" or "Austin, TX" region hint can be matched against a full
 * region name ("British Columbia", "Texas"). Shared by the home-header
 * geocoder (weather.service.ts) and the saved-vs-live location comparison
 * (guest-location.ts). Pure leaf.
 */
export const REGION_ABBREVIATIONS: Record<string, string> = {
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california', co: 'colorado',
  ct: 'connecticut', de: 'delaware', fl: 'florida', ga: 'georgia', hi: 'hawaii', id: 'idaho',
  il: 'illinois', in: 'indiana', ia: 'iowa', ks: 'kansas', ky: 'kentucky', la: 'louisiana',
  me: 'maine', md: 'maryland', ma: 'massachusetts', mi: 'michigan', mn: 'minnesota',
  ms: 'mississippi', mo: 'missouri', mt: 'montana', ne: 'nebraska', nv: 'nevada',
  nh: 'new hampshire', nj: 'new jersey', nm: 'new mexico', ny: 'new york', nc: 'north carolina',
  nd: 'north dakota', oh: 'ohio', ok: 'oklahoma', or: 'oregon', pa: 'pennsylvania',
  ri: 'rhode island', sc: 'south carolina', sd: 'south dakota', tn: 'tennessee', tx: 'texas',
  ut: 'utah', vt: 'vermont', va: 'virginia', wa: 'washington', wv: 'west virginia',
  wi: 'wisconsin', wy: 'wyoming', dc: 'district of columbia',
  bc: 'british columbia', ab: 'alberta', sk: 'saskatchewan', mb: 'manitoba', on: 'ontario',
  qc: 'quebec', ns: 'nova scotia', nb: 'new brunswick', pe: 'prince edward island',
  nl: 'newfoundland and labrador', yt: 'yukon', nt: 'northwest territories', nu: 'nunavut',
};
