/**
 * en-CA (source) — step card (ticket 9f94d009): the checklist pinned above the
 * composer when Digby's answer sends the user out of the chat to follow
 * numbered steps (app/digby/components/StepCard.tsx), and the "Resume steps"
 * pill on other pages that leads back to that chat (StepCardResumePill.tsx).
 */
const stepCard = {
  aria: 'Steps Digby asked you to follow',
  doneCount: '{done} of {total} done',
  dismissTitle: 'Dismiss steps',
  resume: 'Resume steps',
} as const;

export default stepCard;
