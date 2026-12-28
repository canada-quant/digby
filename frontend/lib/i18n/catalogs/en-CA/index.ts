/**
 * en-CA — the SOURCE catalog (docs/I18N.md). Every other locale mirrors this
 * key set exactly (a missing or extra key is a type error in its index.ts and a
 * failure in catalog-parity.test.ts). One module per surface ("namespace"), so
 * a layout only ships the namespaces its screens use.
 */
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

export const enCA = {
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

export type Catalog = typeof enCA;
export type NamespaceName = keyof Catalog;
export const NAMESPACES = Object.keys(enCA) as NamespaceName[];
