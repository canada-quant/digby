import type { NamespaceTranslation } from '../../translate';
import type en from '../en-CA/stepCard';

/** fr-CA — la carte d’étapes épinglée au-dessus de la zone de saisie (les étapes numérotées à suivre hors de la discussion) et la pastille « Reprendre les étapes ». */
const stepCard: NamespaceTranslation<typeof en> = {
  aria: 'Étapes que Digby vous a demandé de suivre',
  doneCount: '{done} sur {total} terminées',
  dismissTitle: 'Masquer les étapes',
  resume: 'Reprendre les étapes',
};

export default stepCard;
