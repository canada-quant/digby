export const API_PREFIX_SEGMENT = 'digby';
export const LEGACY_API_PREFIX_SEGMENT = 'crossmodel';
export const API_PREFIX_SEGMENTS = [API_PREFIX_SEGMENT, LEGACY_API_PREFIX_SEGMENT] as const;
export const API_PREFIX_PATH = `/api/${API_PREFIX_SEGMENT}`;
export const API_PREFIX_PATH_SOURCE = `/api/(?:${API_PREFIX_SEGMENTS.join('|')})`;

export const apiPrefix = (apiBase: string): string =>
  `${apiBase.replace(/\/+$/, '')}/${API_PREFIX_SEGMENT}`;

export const isApiPath = (path: string): boolean => sampleApiPrefixRe().test(path);

export const isApiUrlText = (text: string): boolean =>
  text.includes(`${API_PREFIX_PATH}/`) || text.includes(`/api/${LEGACY_API_PREFIX_SEGMENT}/`);

export const sampleApiPrefixRe = (): RegExp => new RegExp(`^${API_PREFIX_PATH_SOURCE}(?=/|$)`);
