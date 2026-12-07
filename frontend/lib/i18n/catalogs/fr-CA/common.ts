import type { NamespaceTranslation } from '../../translate';
import type en from '../en-CA/common';

/** fr-CA — boutons, dialogues, notifications et états vides ou d’erreur communs. */
const common: NamespaceTranslation<typeof en> = {
  close: 'Fermer',
  cancel: 'Annuler',
  delete: 'Supprimer',
  create: 'Créer',
  move: 'Déplacer',
  retry: 'Réessayer',
  retrying: 'Nouvel essai…',
  loadError: 'Impossible de charger ce contenu — vérifiez votre connexion et réessayez.',
  backToPreviousPage: 'Retour à la page précédente',
  showPassword: 'Afficher le mot de passe',
  hidePassword: 'Masquer le mot de passe',
  loading: 'Chargement…',
  failed: 'Échec.',
  serverUnreachable: 'Impossible de joindre le serveur — réessayez.',
};

export default common;
