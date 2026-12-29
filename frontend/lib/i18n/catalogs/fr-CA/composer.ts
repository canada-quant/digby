import type { NamespaceTranslation } from '../../translate';
import type en from '../en-CA/composer';

/** fr-CA — la zone de saisie des discussions. */
const composer: NamespaceTranslation<typeof en> = {
  placeholderHome: 'Comment puis-je vous aider aujourd’hui\u00a0?',
  placeholderListening: 'À l’écoute… parlez maintenant',
  placeholderDropFiles: 'Déposez vos fichiers ou dossiers ici…',
  addFiles: 'Ajouter des fichiers',
  attachFiles: 'Joindre des fichiers',
  attachMenu: 'Joindre des fichiers ou un dossier',
  attachMenuFiles: 'Téléverser des fichiers',
  attachMenuFolder: 'Téléverser un dossier',
  transcribing: 'Transcription',
  transcribingEllipsis: 'Transcription…',
  stopRecording: 'Arrêter l’enregistrement',
  voiceInput: 'Saisie vocale',
  voiceInputUnsupported: 'La saisie vocale n’est pas prise en charge par ce navigateur',
  voiceInputUnsupportedUseKeyboard: 'La saisie vocale n’est pas prise en charge par ce navigateur. Veuillez utiliser le clavier.',
  voiceServiceNotAllowed: 'La saisie vocale n’est pas disponible sur cet appareil — activez Siri et la dictée dans les Réglages d’iOS, puis rechargez la page.',
  voiceNoMicrophone: 'Aucun microphone n’a été détecté — veuillez vérifier votre appareil.',
  voiceConnectionLost: 'La reconnaissance vocale a perdu sa connexion — vérifiez votre connexion Internet, puis touchez de nouveau le micro.',
  voiceRecognitionError: 'Erreur de reconnaissance vocale. Veuillez réessayer.',
  charCount: '{count} / {max} caractères',
  tooLongSuffix: ' — trop long pour être envoyé',
  messageTooLong: 'Ce message compte {count} caractères — une discussion en accepte au plus {max}. Raccourcissez-le ou divisez-le en plusieurs parties.',
  sendFailed: 'Impossible d’envoyer votre message — veuillez réessayer.',
  placeholderReply: 'Répondre à Digby…',
  placeholderCoding: 'Décrivez ce qu’il faut créer ou corriger…',
  placeholderDropFilesCoding: 'Déposez des fichiers ou dossiers à joindre — images, texte ou code, dossiers, ZIP, ou PDF, DOCX, XLSX…',
  addFilesCoding: 'Ajouter des fichiers — images, fichiers texte ou de code, archives ZIP, ou documents PDF, DOCX, XLSX',
  waitForAnswer: 'Attendez la fin de cette réponse…',
  uploadingAttachments: 'Téléversement de la pièce jointe… envoyez dans un instant…',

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
