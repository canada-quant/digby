/**
 * en-CA (source) — live shared conversations (CHAT-14): the People section of
 * the share dialog, the sidebar's "Shared with you" group, the chat header's
 * presence, the viewer's composer notice and message authors.
 */
const sharing = {
  // Share dialog — People
  peopleTitle: 'People',
  peopleHint: 'Invite people on this Digby into the live conversation. Participants can send messages; viewers read along.',
  identifierLabel: 'Email or username',
  identifierPlaceholder: 'Email or username',
  roleLabel: 'Role',
  roleOwner: 'Owner',
  roleParticipant: 'Participant',
  roleViewer: 'Viewer',
  roleParticipantHint: 'Can send messages',
  roleViewerHint: 'Reads along live',
  invite: 'Invite',
  inviting: 'Inviting…',
  invited: 'Invitation sent to {name}',
  inviteFailed: "Couldn't send the invitation",
  inConversation: 'In this conversation',
  pendingInvites: 'Invited',
  pendingBadge: 'Pending',
  you: 'You',
  removePerson: 'Remove {name}',
  cancelInvite: 'Cancel the invitation for {name}',
  personRemoved: '{name} was removed',
  removeFailed: "Couldn't remove {name}",
  madeParticipant: '{name} can now send messages',
  madeViewer: '{name} can now only read along',
  roleFailed: "Couldn't change the role",
  changeRoleFor: 'Role for {name}',
  noPeopleYet: 'No one else is in this conversation yet.',
  peopleLoading: 'Loading people…',
  peopleLoadFailed: "Couldn't load the people in this conversation.",
  retry: 'Try again',
  membersMax: { one: 'You can invite up to {count} person.', other: 'You can invite up to {count} people.' },
  ownerOnlyManages: 'Only the owner can invite or remove people.',
  blockGhost: "Ghost chats are private and can't be shared with people.",
  blockNamedAgent: 'Chats that belong to an agent stay owner-only for now.',
  blockSupervisor: "Supervisor chats can't be shared with people.",
  blockCoding: "Coding sessions can't be shared with people.",
  widenLabel: 'Let participants use my connected apps',
  widenHintOff: "Participants' messages can only use web search and the files attached here.",
  widenHintOn: "Participants' messages can also use your connected apps. Anything that needs approval still comes to you.",
  widenWarningTitle: 'Share your connected apps?',
  widenWarningBody: "Messages from participants will be able to use your connected apps (email, calendar, drive, Slack and more) through Digby. Your memory stays private, and every action that needs approval still asks you.",
  widenConfirm: 'Turn on',
  widenTurnedOn: 'Participants can now use your connected apps',
  widenTurnedOff: "Participants are back to web search and this chat's files",
  widenFailed: "Couldn't change this setting",
  linkSectionTitle: 'Read-only link',

  // Sidebar — Shared with you
  sharedWithYou: 'Shared with you',
  inviteAsParticipant: '{name} invited you to join',
  inviteAsViewer: '{name} invited you to read along',
  accept: 'Accept',
  decline: 'Decline',
  joined: 'You joined {title}',
  declined: 'Invitation declined',
  acceptFailed: "Couldn't accept the invitation",
  declineFailed: "Couldn't decline the invitation",
  sharedBy: 'Shared by {name}',
  viewOnly: 'View only',
  leave: 'Leave',
  leaveTitle: 'Leave {title}',
  left: 'You left the conversation',
  leaveFailed: "Couldn't leave the conversation",
  sharedLoadFailed: "Couldn't load chats shared with you.",

  // Chat header — presence
  sharedConversation: 'Shared conversation',
  peopleCount: { one: '{count} person in this conversation', other: '{count} people in this conversation' },
  typingOne: '{name} is typing…',
  typingMany: { one: '{count} person is typing…', other: '{count} people are typing…' },
  viewingOne: '{name} is viewing',
  viewingTwo: '{first} and {second} are viewing',
  viewingMany: { one: '{name} and {count} other are viewing', other: '{name} and {count} others are viewing' },
  managePeople: 'People in this conversation',

  // Composer — viewer
  viewerComposerTitle: "You're a viewer",
  viewerComposerBody: 'You can read along live but not send messages. Ask {owner} to make you a participant.',
  removedNotice: 'You no longer have access to this conversation.',

  // Transcript — message authors
  authorYou: 'You',
  messageFrom: 'Message from {name}',
};

export default sharing;
