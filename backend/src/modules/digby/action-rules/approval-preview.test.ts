/**
 * Deterministic unit tests for G09 Specific Approval Cards & Clickable External
 * Receipts (`approval-preview.ts`):
 *  - buildApprovalPreview across every tool family (Gmail, Outlook, Calendar,
 *    Slack/Discord/Teams/iMessage/X, Asana, Drive/Docs/Sheets/Slides/OneDrive,
 *    browser form submits, payments, generic MCP/plugin writes);
 *  - secret redaction & length bounding;
 *  - extractExternalReceipt across JSON & plain-text tool outputs, safety
 *    filtering (HTTPS-only, no credentials/tokens, no failure/internal noise).
 */

import { buildApprovalPreview, extractExternalReceipt } from './approval-preview';

describe('buildApprovalPreview — tool families', () => {
  it('Gmail send, draft, manage_draft, delete, trash, labels, and settings', () => {
    const send = buildApprovalPreview('gmail_send_email', {
      to: 'ann@acme.com',
      cc: 'bob@acme.com',
      subject: 'Q4 Forecast',
      body: 'Attached are the latest figures for review.',
      attachments: [{ filename: 'q4.pdf' }],
      label: 'Work',
    });
    expect(send).toEqual({
      who: 'ann@acme.com (cc bob@acme.com)',
      where: 'Gmail (Work)',
      whatChanges: 'Send email "Q4 Forecast" — Attached are the latest figures for review. (1 attachment)',
      reversible: false,
    });

    const draft = buildApprovalPreview('gmail_create_draft', {
      to: 'ann@acme.com',
      subject: 'Draft proposal',
      body: 'Let me know what you think.',
    });
    expect(draft).toMatchObject({
      who: 'ann@acme.com',
      where: 'Gmail Drafts',
      reversible: true,
    });
    expect(draft.whatChanges).toContain('Save draft');

    expect(buildApprovalPreview('gmail_manage_draft', { action: 'send', draftId: 'dr_1', to: 'a@b.com', subject: 'Hi' }).reversible).toBe(false);
    expect(buildApprovalPreview('gmail_manage_draft', { action: 'update', draftId: 'dr_1', subject: 'Hi' }).reversible).toBe(true);
    expect(buildApprovalPreview('gmail_manage_draft', { action: 'delete', draftId: 'dr_1' }).reversible).toBe(false);

    const del = buildApprovalPreview('gmail_delete_message', { messageId: 'msg_99' });
    expect(del).toEqual({
      where: 'Gmail',
      whatChanges: 'Permanently delete message msg_99',
      reversible: false,
    });

    expect(buildApprovalPreview('gmail_trash_message', { messageId: 'msg_10' })).toMatchObject({
      where: 'Gmail',
      reversible: true,
    });
    expect(buildApprovalPreview('gmail_modify_labels', { action: 'modify_message', messageId: 'msg_10', addLabelIds: ['STARRED'], removeLabelIds: ['INBOX'] })).toMatchObject({
      where: 'Gmail',
      reversible: true,
    });
    expect(buildApprovalPreview('gmail_manage_sharing_settings', { resource: 'forwarding_address', action: 'create', forwardingEmail: 'fwd@acme.com' })).toMatchObject({
      who: 'fwd@acme.com',
      where: 'Gmail Settings',
      reversible: true,
    });
  });

  it('Outlook send, reply, draft, and delete', () => {
    const send = buildApprovalPreview('outlook_send_mail', {
      to: 'cfo@contoso.com',
      subject: 'Board pack',
      body: 'Ready for Friday.',
    });
    expect(send).toMatchObject({
      who: 'cfo@contoso.com',
      where: 'Outlook',
      reversible: false,
    });
    expect(send.whatChanges).toContain('Send email "Board pack"');

    const draft = buildApprovalPreview('outlook_create_draft', {
      to: 'cfo@contoso.com',
      subject: 'Draft',
      body: 'WIP',
    });
    expect(draft).toMatchObject({ where: 'Outlook Drafts', reversible: true });

    const reply = buildApprovalPreview('outlook_reply', { messageId: 'm_1', replyAll: true, body: 'Sounds good.' });
    expect(reply).toMatchObject({ who: 'All participants on thread', where: 'Outlook', reversible: false });

    expect(buildApprovalPreview('outlook_delete_mail', { messageId: 'm_2' }).reversible).toBe(false);
  });

  it('Calendar create, update, delete, and RSVP (Google + Outlook)', () => {
    const create = buildApprovalPreview('calendar_create_event', {
      summary: 'Design review',
      start: '2026-12-05T15:00:00Z',
      end: '2026-12-05T16:00:00Z',
      attendees: ['alex@acme.com', 'sam@acme.com'],
    });
    expect(create).toEqual({
      who: 'alex@acme.com, sam@acme.com',
      where: 'Google Calendar',
      whatChanges: 'Create event "Design review" (2026-12-05T15:00:00Z → 2026-12-05T16:00:00Z)',
      reversible: true,
    });

    const update = buildApprovalPreview('outlook_update_event', {
      eventId: 'evt_7',
      subject: 'Design review (moved)',
      start: '2026-12-06T15:00:00Z',
      end: '2026-12-06T16:00:00Z',
    });
    expect(update).toMatchObject({ where: 'Outlook Calendar', reversible: true });
    expect(update.whatChanges).toContain('Update event "Design review (moved)"');

    const del = buildApprovalPreview('calendar_delete_event', { eventId: 'evt_7', summary: 'Old standup' });
    expect(del).toMatchObject({ where: 'Google Calendar', reversible: false });
    expect(del.whatChanges).toContain('Delete event "Old standup"');

    const rsvp = buildApprovalPreview('calendar_rsvp_event', { eventId: 'evt_8', summary: 'Lunch', response: 'accepted' });
    expect(rsvp).toMatchObject({ where: 'Google Calendar', reversible: true });
    expect(rsvp.whatChanges).toContain('RSVP "accepted"');
  });

  it('Slack, Discord, Teams, iMessage, and X posts', () => {
    expect(buildApprovalPreview('slack_post_message', { channel: '#releases', text: 'v2.4 is live', thread_ts: '1700000.1' })).toEqual({
      who: '#releases',
      where: 'Slack · #releases',
      whatChanges: 'Post message in thread: v2.4 is live',
      reversible: false,
    });
    expect(buildApprovalPreview('slack_post_message', { channel: 'D01234567', text: 'ping' }).whatChanges).toContain('Send DM');

    expect(buildApprovalPreview('discord_send_message', { channelId: '98765', text: 'Hello server' })).toMatchObject({
      who: '98765',
      where: 'Discord · 98765',
      reversible: false,
    });
    expect(buildApprovalPreview('discord_send_dm', { userId: 'u_42', text: 'Direct hello' })).toMatchObject({
      who: 'u_42',
      where: 'Discord DM',
      reversible: false,
    });
    expect(buildApprovalPreview('teams_post_channel_message', { channelId: 'ch_1', text: 'Status update' })).toMatchObject({
      where: 'Microsoft Teams · ch_1',
      reversible: false,
    });
    expect(buildApprovalPreview('teams_send_chat_message', { chatId: 'chat_9', text: 'Quick check' })).toMatchObject({
      where: 'Microsoft Teams Chat',
      reversible: false,
    });
    expect(buildApprovalPreview('imessage_send', { to: '+15551234567', text: 'Running 5m late', device: 'MacBook Pro' })).toEqual({
      who: '+15551234567',
      where: 'iMessage (MacBook Pro)',
      whatChanges: 'Send iMessage: Running 5m late',
      reversible: false,
    });
    expect(buildApprovalPreview('x_post', { text: 'Launching Digby 2.0!' })).toEqual({
      who: 'Public on X',
      where: 'X (Twitter)',
      whatChanges: 'Publish post: Launching Digby 2.0!',
      reversible: false,
    });
  });

  it('Asana create and update', () => {
    const created = buildApprovalPreview('asana_create_task', {
      name: 'Publish Q4 report',
      project: 'Finance',
      assignee: 'me',
      dueOn: '2026-12-15',
    });
    expect(created).toEqual({
      who: 'me',
      where: 'Asana · Finance',
      whatChanges: 'Create task "Publish Q4 report" · due 2026-12-15',
      reversible: true,
    });

    const updated = buildApprovalPreview('asana_update_task', {
      taskId: '120999',
      completed: true,
    });
    expect(updated).toEqual({
      where: 'Asana',
      whatChanges: 'Update task 120999 (mark completed)',
      reversible: true,
    });
  });

  it('Drive, Docs, Sheets, Slides, and OneDrive writes', () => {
    expect(buildApprovalPreview('docs_create_document', { title: 'Spec v1', bodyText: 'Overview section' })).toMatchObject({
      where: 'Google Docs',
      reversible: true,
    });
    expect(buildApprovalPreview('docs_append_text', { documentId: 'doc_1', text: 'New notes' })).toMatchObject({
      where: 'Google Docs',
      reversible: true,
    });
    expect(buildApprovalPreview('sheets_create_spreadsheet', { title: 'Budget', rows: [['Item', 'Cost'], ['Cloud', 100]] })).toMatchObject({
      where: 'Google Sheets',
      whatChanges: 'Create spreadsheet "Budget" (2 rows)',
      reversible: true,
    });
    expect(buildApprovalPreview('sheets_write_values', { spreadsheetId: 'sh_1', range: 'Sheet1!A1:B2', rows: [[1, 2]] })).toMatchObject({
      where: 'Google Sheets',
      reversible: true,
    });
    expect(buildApprovalPreview('slides_create_presentation', { title: 'Board Deck', slides: [{ title: 'Intro' }, { title: 'Metrics' }] })).toMatchObject({
      where: 'Google Slides',
      whatChanges: 'Create presentation "Board Deck" (2 slides)',
      reversible: true,
    });
    expect(buildApprovalPreview('drive_upload_file', { name: 'report.md', content: '# Hi', convertTo: 'doc' })).toMatchObject({
      where: 'Google Drive',
      whatChanges: 'Upload file "report.md" (as Google doc)',
      reversible: true,
    });
    expect(buildApprovalPreview('onedrive_upload_file', { name: 'notes.md', folderPath: 'Work/2026', content: 'abc' })).toMatchObject({
      where: 'OneDrive · /Work/2026',
      whatChanges: 'Upload file "notes.md"',
      reversible: true,
    });
  });

  it('Browser form submits and payments extract amount and mark irreversible', () => {
    const form = buildApprovalPreview('browser_submit_form', {
      url: 'https://checkout.acme.test/pay?session_id=secret123',
      formName: 'Complete order',
      fields: { email: 'buyer@acme.test', total: '$149.00 CAD', cardNumber: '4242-4242-4242-4242' },
    });
    expect(form.where).toBe('Browser · checkout.acme.test');
    expect(form.amount).toBe('$149.00 CAD');
    expect(form.reversible).toBe(false);
    expect(form.whatChanges).toContain('Submit browser form: Complete order');
    expect(form.where).not.toContain('secret123');
    expect(form.whatChanges).not.toContain('4242-4242');

    const savedLogin = buildApprovalPreview('browser.saved_login_reuse', { host: 'portal.example.com' });
    expect(savedLogin).toEqual({
      where: 'Browser · portal.example.com',
      whatChanges: 'Sign in to portal.example.com using a saved login',
      reversible: true,
    });
  });

  it('Generic MCP and plugin writes handle reversible, payment, and delete semantics', () => {
    const linear = buildApprovalPreview('mcp_linear_create_issue', {
      title: 'Fix OAuth refresh',
      assignee: 'maya',
    });
    expect(linear).toEqual({
      who: 'maya',
      where: 'MCP · Linear',
      whatChanges: 'Create Issue: Fix OAuth refresh',
      reversible: true,
    });

    const stripe = buildApprovalPreview('mcp_stripe_create_charge', {
      customer: 'cus_123',
      amount_cents: 4999,
      currency: 'usd',
      description: 'Pro annual renewal',
    });
    expect(stripe).toEqual({
      who: 'cus_123',
      where: 'MCP · Stripe',
      whatChanges: 'Create Charge: Pro annual renewal',
      amount: '49.99 USD',
      reversible: false,
    });

    const del = buildApprovalPreview('mcp_github_delete_repo', { name: 'legacy-app' });
    expect(del).toMatchObject({
      where: 'MCP · Github',
      reversible: false,
    });

    const plugin = buildApprovalPreview('plugin_ticketing_close_ticket', { id: 'TKT-8' });
    expect(plugin).toMatchObject({
      where: 'Plugin · Ticketing',
      reversible: true,
    });
  });
});

describe('buildApprovalPreview — secret redaction and length bounds', () => {
  it('never leaks raw API keys, Bearer tokens, JWTs, passwords, or sensitive arg keys', () => {
    const fakeKey = ['sk', 'live', '99998888777766665555'].join('_');
    const fakeGhp = ['ghp', 'AaBbCcDdEeFfGgHh11223344'].join('_');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const preview = buildApprovalPreview('mcp_custom_sync', {
      apiKey: fakeKey,
      authorization: `Bearer ${fakeGhp}`,
      password: 'MySuperSecretPassword!9',
      notes: `Use token ${fakeJwt} and https://admin:s3cr3tPass@internal.test/hook?access_token=${fakeGhp}`,
    });
    const combined = JSON.stringify(preview);
    expect(combined).not.toContain(fakeKey);
    expect(combined).not.toContain(fakeGhp);
    expect(combined).not.toContain(fakeJwt);
    expect(combined).not.toContain('MySuperSecretPassword!9');
    expect(combined).not.toContain('s3cr3tPass');
    expect(combined).toContain('[REDACTED]');
  });

  it('bounds field lengths cleanly on oversized inputs', () => {
    const preview = buildApprovalPreview('gmail_send_email', {
      to: Array.from({ length: 20 }, (_, i) => `person${i}@long-example-domain.test`).join(', '),
      subject: 'S'.repeat(500),
      body: 'B'.repeat(2000),
    });
    expect((preview.who ?? '').length).toBeLessThanOrEqual(140);
    expect(preview.where.length).toBeLessThanOrEqual(120);
    expect(preview.whatChanges.length).toBeLessThanOrEqual(220);
    expect(preview.whatChanges.endsWith('…')).toBe(true);
  });
});

describe('extractExternalReceipt — URL and record ID extraction', () => {
  it('extracts htmlLink, webLink, webUrl, permalink_url, html_url, and ids.link across providers', () => {
    expect(extractExternalReceipt(
      'calendar_create_event',
      JSON.stringify({ ok: true, id: 'evt_123', htmlLink: 'https://calendar.google.com/calendar/event?eid=abc123' }),
    )).toEqual({
      url: 'https://calendar.google.com/calendar/event?eid=abc123',
      recordId: 'evt_123',
      label: 'Google Calendar event',
    });

    expect(extractExternalReceipt(
      'outlook_create_event',
      JSON.stringify({ ok: true, ids: { eventId: 'AAMk-1' }, webLink: 'https://outlook.office365.com/owa/?itemid=AAMk-1' }),
    )).toEqual({
      url: 'https://outlook.office365.com/owa/?itemid=AAMk-1',
      recordId: 'AAMk-1',
      label: 'Outlook Calendar event',
    });

    expect(extractExternalReceipt(
      'onedrive_upload_file',
      JSON.stringify({ ok: true, id: 'ITEM-9', webUrl: 'https://contoso-my.sharepoint.com/personal/u/Documents/Plan.docx' }),
    )).toEqual({
      url: 'https://contoso-my.sharepoint.com/personal/u/Documents/Plan.docx',
      recordId: 'ITEM-9',
      label: 'OneDrive file',
    });

    expect(extractExternalReceipt(
      'asana_create_task',
      JSON.stringify({ ok: true, data: { gid: '120001234', permalink_url: 'https://app.asana.com/0/111/120001234' } }),
    )).toEqual({
      url: 'https://app.asana.com/0/111/120001234',
      recordId: '120001234',
      label: 'Asana task',
    });

    expect(extractExternalReceipt(
      'slack_post_message',
      JSON.stringify({ ok: true, ts: '1733172000.000100', permalink: 'https://acme.slack.com/archives/C123/p1733172000000100' }),
    )).toEqual({
      url: 'https://acme.slack.com/archives/C123/p1733172000000100',
      recordId: '1733172000.000100',
      label: 'Slack message',
    });

    expect(extractExternalReceipt(
      'docs_create_document',
      JSON.stringify({ ok: true, tool: 'docs_create_document', ids: { documentId: '1AbC_xyz', link: 'https://docs.google.com/document/d/1AbC_xyz/edit' }, message: 'Created.' }),
    )).toEqual({
      url: 'https://docs.google.com/document/d/1AbC_xyz/edit',
      recordId: '1AbC_xyz',
      label: 'Google Doc',
    });

    expect(extractExternalReceipt(
      'mcp_github_create_pr',
      JSON.stringify({ ok: true, html_url: 'https://github.com/acme/repo/pull/42', id: '42' }),
    )).toEqual({
      url: 'https://github.com/acme/repo/pull/42',
      recordId: '42',
      label: 'GitHub pull request',
    });
  });

  it('extracts external record IDs from plain text or JSON even without a URL', () => {
    expect(extractExternalReceipt(
      'gmail_send_email',
      JSON.stringify({ ok: true, tool: 'gmail_send_email', ids: { messageId: '193a8bc' }, message: 'Sent.' }),
    )).toEqual({
      recordId: '193a8bc',
      label: 'Sent email in Gmail',
    });

    expect(extractExternalReceipt(
      'mcp_linear_create_issue',
      '[MCP · Linear · create_issue]\ncreated ISSUE-9 https://linear.app/acme/issue/ISSUE-9',
    )).toEqual({
      url: 'https://linear.app/acme/issue/ISSUE-9',
      recordId: 'ISSUE-9',
      label: 'Linear issue',
    });
  });

  it('rejects unsafe schemes, embedded credentials, secret query params, failures, and internal non-external tools', () => {
    expect(extractExternalReceipt('mcp_x_run', JSON.stringify({ url: 'javascript:alert(1)' }))).toBeNull();
    expect(extractExternalReceipt('mcp_x_run', JSON.stringify({ url: 'http://example.com/insecure' }))).toBeNull();
    expect(extractExternalReceipt('mcp_x_run', JSON.stringify({ url: 'https://localhost:3000/admin' }))).toBeNull();
    expect(extractExternalReceipt('mcp_x_run', JSON.stringify({ url: 'https://user:pass@example.com/doc' }))).toBeNull();

    const stripped = extractExternalReceipt(
      'mcp_notion_create_page',
      JSON.stringify({ ok: true, url: 'https://www.notion.so/page-1?token=supersecret&view=full' }),
    );
    expect(stripped).toEqual({
      url: 'https://www.notion.so/page-1?view=full',
      label: 'Notion page',
    });

    expect(extractExternalReceipt('gmail_send_email', JSON.stringify({ ok: false, message: 'Auth failed', ids: { messageId: 'm1' } }))).toBeNull();
    expect(extractExternalReceipt('gmail_send_email', JSON.stringify({ ok: false, needsConfirmation: true, confirmationId: 'cf_1' }))).toBeNull();
    expect(extractExternalReceipt('gmail_send_email', 'NOT SENT: rate limited')).toBeNull();
    expect(extractExternalReceipt('gmail_send_email', 'Error: timeout')).toBeNull();

    // Internal Digby platform tools with no external URL must return null
    expect(extractExternalReceipt('cancel_schedule', 'done: cancelled sch1')).toBeNull();
    expect(extractExternalReceipt('pause_schedule', JSON.stringify({ ok: true, tool: 'pause_schedule', ids: { scheduleId: 'sch1', chatId: 'c1' } }))).toBeNull();
    expect(extractExternalReceipt('start_coding_session', JSON.stringify({ ok: true, ids: { sessionId: 's1' } }))).toBeNull();
  });
});
