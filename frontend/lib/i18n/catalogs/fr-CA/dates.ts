import type { NamespaceTranslation } from '../../translate';
import type en from '../en-CA/dates';

/** fr-CA — les mots de date qu’Intl ne fournit pas (le reste vient d’Intl en fr-CA). */
const dates: NamespaceTranslation<typeof en> = {
  justNow: 'à l’instant',
  inUnderAMinute: 'dans <\u00a01\u00a0min',
  recencyToday: 'Aujourd’hui',
  recencyYesterday: 'Hier',
  recencyWeek: '7 derniers jours',
  recencyMonth: '30 derniers jours',
  recencyOlder: 'Plus anciennes',
};

export default dates;
