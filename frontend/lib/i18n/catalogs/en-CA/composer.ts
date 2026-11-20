/** en-CA (source) — the chat composer (ChatComposer, the home composer's attach / mic / counter). */
const composer = {
  placeholderHome: 'How can I help today?',
  placeholderListening: '🎤 Listening… speak now',
  placeholderDropFiles: '📎 Drop files here…',
  addFiles: 'Add files',
  attachFiles: 'Attach files',
  transcribing: 'Transcribing',
  transcribingEllipsis: 'Transcribing…',
  stopRecording: 'Stop recording',
  voiceInput: 'Voice input',
  charCount: '{count} / {max} characters',
  tooLongSuffix: ' — too long to send',
  messageTooLong: 'Message is {count} characters — chat accepts at most {max}. Trim it or split it into parts.',
  sendFailed: 'Failed to send your message — please try again.',
  placeholderReply: 'Reply to Digby…',
  placeholderCoding: 'Describe what to build or fix…',
  placeholderDropFilesCoding: '📎 Drop files to attach — images, text/code, or PDF/DOCX/XLSX…',
  addFilesCoding: 'Add files — images, text/code files, or PDF/DOCX/XLSX documents',
  waitForAnswer: 'Wait for this answer…',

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
