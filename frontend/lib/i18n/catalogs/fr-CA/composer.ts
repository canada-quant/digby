import type { NamespaceTranslation } from '../../translate';
import type en from '../en-CA/composer';

/** fr-CA — la zone de saisie des discussions. */
const composer: NamespaceTranslation<typeof en> = {
  placeholderHome: 'Comment puis-je vous aider aujourd’hui\u00a0?',
  placeholderListening: '🎤 À l’écoute… parlez maintenant',
  placeholderDropFiles: '📎 Déposez vos fichiers ici…',
  addFiles: 'Ajouter des fichiers',
  attachFiles: 'Joindre des fichiers',
  transcribing: 'Transcription',
  transcribingEllipsis: 'Transcription…',
  stopRecording: 'Arrêter l’enregistrement',
  voiceInput: 'Saisie vocale',
  charCount: '{count} / {max} caractères',
  tooLongSuffix: ' — trop long pour être envoyé',
  messageTooLong: 'Ce message compte {count} caractères — une discussion en accepte au plus {max}. Raccourcissez-le ou divisez-le en plusieurs parties.',
  sendFailed: 'Impossible d’envoyer votre message — veuillez réessayer.',
  placeholderReply: 'Répondre à Digby…',
  placeholderCoding: 'Décrivez ce qu’il faut créer ou corriger…',
  placeholderDropFilesCoding: '📎 Déposez des fichiers à joindre — images, texte ou code, ou PDF, DOCX, XLSX…',
  addFilesCoding: 'Ajouter des fichiers — images, fichiers texte ou de code, ou documents PDF, DOCX, XLSX',
  waitForAnswer: 'Attendez la fin de cette réponse…',

  stopRun: 'Arrêter l’exécution',
  stopGenerating: 'Arrêter la génération',
  steerRunTitle: 'Orienter l’exécution — transmettre ceci à l’agent maintenant',
  steerRun: 'Orienter l’exécution',
  queueMessage: 'Mettre le message en file d’attente',
  send: 'Envoyer',
  sendMessage: 'Envoyer le message',
  interruptChatLabel: 'Envoyer maintenant — arrêter la réponse en cours',
  interruptChatTitle: 'Envoyer maintenant — arrêter cette réponse et envoyer votre message immédiatement.',
  interruptCodeLabel: 'Envoyer maintenant — arrêter cette exécution',
  interruptCodeTitle: 'Envoyer maintenant — arrêter cette exécution et envoyer votre message immédiatement.',
};

export default composer;
