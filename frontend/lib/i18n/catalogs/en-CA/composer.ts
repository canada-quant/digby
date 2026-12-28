/** en-CA (source) — the chat composer (ChatComposer, the home composer's attach / mic / counter). */
const composer = {
  placeholderHome: 'How can I help today?',
  placeholderListening: 'Listening… speak now',
  placeholderDropFiles: 'Drop files or folders here…',
  addFiles: 'Add files',
  attachFiles: 'Attach files',
  attachMenu: 'Attach files or folder',
  attachMenuFiles: 'Upload files',
  attachMenuFolder: 'Upload folder',
  transcribing: 'Transcribing',
  transcribingEllipsis: 'Transcribing…',
  stopRecording: 'Stop recording',
  voiceInput: 'Voice input',
  // Dictation capability + engine errors (lib/speech-audio.ts)
  voiceInputUnsupported: 'Voice input is not supported in this browser',
  voiceInputUnsupportedUseKeyboard: 'Voice input is not supported in this browser. Please use the keyboard.',
  voiceServiceNotAllowed: 'Voice input is unavailable on this device — enable Siri & Dictation in iOS Settings, then reload the page.',
  voiceNoMicrophone: 'No microphone was found — please check your device.',
  voiceConnectionLost: 'Voice recognition lost its connection — check your internet, then tap the mic again.',
  voiceRecognitionError: 'Voice recognition error. Please try again.',
  charCount: '{count} / {max} characters',
  tooLongSuffix: ' — too long to send',
  messageTooLong: 'Message is {count} characters — chat accepts at most {max}. Trim it or split it into parts.',
  sendFailed: 'Failed to send your message — please try again.',
  placeholderReply: 'Reply to Digby…',
  placeholderCoding: 'Describe what to build or fix…',
  placeholderDropFilesCoding: 'Drop files or folders to attach — images, text/code, folders, ZIP, or PDF/DOCX/XLSX…',
  addFilesCoding: 'Add files — images, text/code files, ZIP archives, or PDF/DOCX/XLSX documents',
  waitForAnswer: 'Wait for this answer…',
  uploadingAttachments: 'Uploading attachment(s) — send in a moment…',

  // Send / stop circle (ChatComposer)
  stopRun: 'Stop the run',
  stopGenerating: 'Stop generating',
  steerRunTitle: 'Steer the run — send this to the agent now',
  steerRun: 'Steer the run',
  queueMessage: 'Queue message',
  send: 'Send',
  sendMessage: 'Send message',
  // The small interrupt control (lib/queue-controls INTERRUPT_AFFORDANCE)
  interruptChatLabel: 'Send now — stop the current answer',
  interruptChatTitle: 'Send now — stop this answer and send your message immediately.',
  interruptCodeLabel: 'Send now — stop this run',
  interruptCodeTitle: 'Send now — stop this run and send your message immediately.',
} as const;

export default composer;
