/**
 * fr-CA — Canadian French (docs/I18N.md: OQLF-friendly vocabulary, « » quotes,
 * a non-breaking space before : ; ? ! and inside « », typographic apostrophes).
 * Typed against the en-CA source: a missing or extra key is a type error.
 */
import type { CatalogTranslation } from '../../translate';
import common from './common';
import auth from './auth';
import dates from './dates';
import account from './account';
import composer from './composer';
import chat from './chat';
import nav from './nav';
import home from './home';
import meetings from './meetings';
import sharing from './sharing';
import agents from './agents';
import telephony from './telephony';
import notes from './notes';
import connectors from './connectors';
import teamAgents from './teamAgents';
import skills from './skills';
import workSync from './workSync';
import chatCapabilities from './chatCapabilities';
import memoryStudio from './memoryStudio';
import routines from './routines';
import stepCard from './stepCard';

export const frCA: CatalogTranslation = {
  common,
  auth,
  dates,
  account,
  composer,
  chat,
  nav,
  home,
  meetings,
  sharing,
  agents,
  notes,
  connectors,
  teamAgents,
  skills,
  telephony,
  workSync,
  chatCapabilities,
  memoryStudio,
  routines,
  stepCard,
};
