/**
 * Memory & Procedural Learning Platform Tools (Memory & Context Upgrade — Phases 2 & 3).
 *
 * Modular tool pack wired into platform-tools.ts (same pattern as housekeeping-tools.ts):
 *   - recall_past_chats     (READ)    : unbounded semantic + FTS episodic recall across past chats
 *   - list_learnings        (READ)    : list approved & pending proposed procedural learnings
 *   - manage_learning       (MUTATING): propose / save / approve / reject scoped procedural learnings
 *   - query_knowledge_graph (READ)    : 1-hop / 2-hop bi-temporal entity-relationship recall
 *   - get_document_outline  (READ)    : hierarchical section TOC for any Knowledge Base document
 */

import type { ToolContext } from '../coding/tools';
import type {
  ProceduralScopeType,
  ProceduralLearningStatus,
} from '../memory/procedural-learnings.service';
import { stripPgUnsafe } from '../memory/text-utils';

export const MEMORY_TOOL_NAMES = [
  'recall_past_chats',
  'list_learnings',
  'manage_learning',
  'query_knowledge_graph',
  'get_document_outline',
] as const;
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];
export const isMemoryTool = (name: string): name is MemoryToolName =>
  (MEMORY_TOOL_NAMES as readonly string[]).includes(name);

export const MEMORY_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'recall_past_chats',
      description: '5-shape conversation history recall (semantic summaries + direct verbatim message transcripts): DISCOVERY (topic query with automatic AND→OR relaxation, echo suppression, and schedule demotion), SCROLL (chatId + aroundMessageId ±window with nearest-anchor snapping), SEARCH-IN-CHAT (chatId + query/exactPhrase), READ (chatId alone), and BROWSE (date/role/title/project filters or recent browse). Redacts secrets before windowing. Read-only, owner-scoped, never gated.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Conceptual/topic search query. Optional when chatId, aroundMessageId, exactPhrase, dateFrom, dateTo, chatTitle, role, or projectId is given.' },
          chatId: { type: 'string', description: 'Target chat id for SCROLL (with aroundMessageId), SEARCH-IN-CHAT (with query/exactPhrase), or READ (alone).' },
          aroundMessageId: { type: 'string', description: 'Anchor message id for ±window scroll mode inside chatId (snaps to nearest surviving message if compacted or deleted).' },
          anchorTimestamp: { type: 'string', description: 'Optional ISO-8601 timestamp hint for nearest-anchor snapping when aroundMessageId was compacted/deleted.' },
          window: { type: 'number', description: 'Messages before and after aroundMessageId in scroll mode (default 5, range 1–20).' },
          exactPhrase: { type: 'string', description: 'Exact case-insensitive substring to find verbatim inside message text (e.g. a price, quote, brand, SKU, or URL).' },
          dateFrom: { type: 'string', description: 'Inclusive start date/timestamp (YYYY-MM-DD or ISO-8601).' },
          dateTo: { type: 'string', description: 'Inclusive end date/timestamp (YYYY-MM-DD or ISO-8601).' },
          role: { type: 'string', enum: ['all', 'user', 'assistant'], description: 'Filter verbatim messages by author: "user" (what the user actually said), "assistant", or "all" (default).' },
          chatTitle: { type: 'string', description: 'Case-insensitive substring filter on chat title.' },
          projectId: { type: 'string', description: 'Optional project/folder id to restrict search to chats in that folder.' },
          sortBy: { type: 'string', enum: ['relevance', 'newest', 'oldest'], description: 'Sort order: "relevance" (default with query), "newest" (default for date/filter browse), or "oldest".' },
          dedupeByChat: { type: 'boolean', description: 'If true (default), return at most 1 hit per chat. Set false to inspect multiple individual messages across/within chats.' },
          includeCurrentChat: { type: 'boolean', description: 'Include messages from the current chat as well (default false).' },
          includeArchived: { type: 'boolean', description: 'Include archived chats (default false).' },
          limit: { type: 'number', description: 'Max hits to return (default 8, max 25).' },
          offset: { type: 'number', description: 'Pagination offset for scanning more transcript matches (default 0, max 200).' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_learnings',
      description: 'List approved and/or pending proposed procedural learnings (workflow rules & conventions) for the current project, user, and/or global instance scope. Read-only, never gated.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'project', 'user', 'global'], description: 'Which scope to list (default "all").' },
          projectId: { type: 'string', description: 'Project id when listing project learnings (defaults to this chat\'s project).' },
          status: { type: 'string', enum: ['all', 'approved', 'proposed', 'rejected', 'superseded'], description: 'Filter by lifecycle status (default "all").' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'manage_learning',
      description: 'Propose, save, approve, or reject a scoped procedural learning (a standing workflow rule like "when drafting CQL briefs, default to CAD pricing" or "never ask for GitHub on blank folders"). Scopes: project | user | global (global approval is admin-only). On a live user turn, action="save" stores and approves immediately; machine/background runs may only use action="propose" (untouched until approved). Secret-scanned.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['propose', 'save', 'approve', 'reject'], description: 'Lifecycle action.' },
          scope: { type: 'string', enum: ['project', 'user', 'global'], description: 'Target scope (defaults to "project" if in a project, else "user").' },
          projectId: { type: 'string', description: 'Target project id for scope="project" (defaults to this chat\'s project).' },
          key: { type: 'string', description: 'Optional short slug key (e.g. "cql_pdf_currency") for deduplication/supersession.' },
          trigger: { type: 'string', description: 'When this rule applies (e.g. "generating CQL financial decks"). Required for propose/save.' },
          rule: { type: 'string', description: 'The concise actionable procedural rule (8-360 chars). Required for propose/save.' },
          learningId: { type: 'string', description: 'Learning id (lrn_...) required for approve/reject.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_knowledge_graph',
      description: 'Query Digby\'s temporal entity-relationship knowledge graph for structured facts about people, organizations, projects, systems, prices, or decisions (project-scoped first to disambiguate homonyms). Supports 1-hop or 2-hop traversal and optional superseded history (`includeHistory: true` shows what changed and when). Read-only, owner-scoped, never gated.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Entity name, topic, or question to look up in the knowledge graph.' },
          projectId: { type: 'string', description: 'Optional project id to prioritize (defaults to this chat\'s project).' },
          hops: { type: 'number', enum: [1, 2], description: 'Traversal depth: 1 for direct facts (default), 2 to include connected neighbor entities.' },
          includeHistory: { type: 'boolean', description: 'Include superseded historical facts with validTo dates (default false).' },
          limit: { type: 'number', description: 'Max edges to return (default 12, max 25).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_document_outline',
      description: 'Inspect the hierarchical Table of Contents (headings, breadcrumb section paths, and per-section summaries) of a Knowledge Base document, OR pass `sectionIndex` to read that specific section\'s verbatim chunks directly (PageIndex-style vectorless tree navigation — works with or without embeddings). Read-only, access-checked, never gated.',
      parameters: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Knowledge Base document id (from the Memory Manifest or list_knowledge_documents).' },
          documentName: { type: 'string', description: 'Optional document name substring if documentId is unknown (searches current project).' },
          projectId: { type: 'string', description: 'Optional project id when looking up by documentName (defaults to this chat\'s project).' },
          sectionIndex: { type: 'number', description: 'Optional 0-based section index from the outline to pull that section\'s verbatim chunks directly.' },
          chunkOffset: { type: 'number', description: 'Optional pagination offset within the selected section\'s chunks (default 0).' },
          maxChunks: { type: 'number', description: 'Optional max chunks to return when reading a section (default 8, max 20).' },
        },
      },
    },
  },
];

const j = (obj: Record<string, unknown>) => JSON.stringify(obj);

export async function executeMemoryTool(
  ctx: ToolContext,
  name: MemoryToolName,
  args: any,
  deps: { platform: any },
): Promise<string> {
  const userId = ctx.userId;
  if (!userId) {
    return j({ ok: false, tool: name, reason: 'anonymous', message: 'Sign in to access persistent memory and procedural learnings.' });
  }
  // Wave-11 P1: fail closed for shared-chat non-owner participants and SUP-6
  // team-agent member threads so personal memory/learnings/KG/outlines never
  // leak or mutate across isolation boundaries.
  if (ctx.sharedToolPolicy || ctx.teamIdentity) {
    return j({ ok: false, tool: name, reason: 'forbidden', message: 'Personal memory tools are not available in this isolated context.' });
  }
  // Wave-11 P1: plain/ungrouped chats live inside the hidden User Space project
  // (ctx.projectMemoryIsolated === true). Never default project-scoped memory
  // tools into User Space (which would black-hole learnings or leak across
  // unrelated ungrouped chats).
  const defaultProjectId = !ctx.projectMemoryIsolated && ctx.projectId && ctx.projectId !== 'chat' ? ctx.projectId : '';

  switch (name) {
    case 'recall_past_chats': {
      const query = typeof args?.query === 'string' ? stripPgUnsafe(args.query).trim() : '';
      const chatId = typeof args?.chatId === 'string' && stripPgUnsafe(args.chatId).trim() ? stripPgUnsafe(args.chatId).trim() : null;
      const aroundMessageId = typeof args?.aroundMessageId === 'string' && stripPgUnsafe(args.aroundMessageId).trim()
        ? stripPgUnsafe(args.aroundMessageId).trim()
        : null;
      const anchorTimestamp = typeof args?.anchorTimestamp === 'string' && stripPgUnsafe(args.anchorTimestamp).trim()
        ? stripPgUnsafe(args.anchorTimestamp).trim()
        : null;
      const scrollWindow = args?.window !== undefined ? Math.max(1, Math.min(20, Math.floor(Number(args.window) || 5))) : 5;
      const exactPhrase = typeof args?.exactPhrase === 'string' ? stripPgUnsafe(args.exactPhrase).trim() : '';
      const chatTitle = typeof args?.chatTitle === 'string' ? stripPgUnsafe(args.chatTitle).trim() : '';
      const dateFromRaw = typeof args?.dateFrom === 'string' ? stripPgUnsafe(args.dateFrom).trim() : '';
      const dateToRaw = typeof args?.dateTo === 'string' ? stripPgUnsafe(args.dateTo).trim() : '';
      const role = args?.role === 'user' || args?.role === 'assistant' ? args.role : 'all';
      const projectId = typeof args?.projectId === 'string' && stripPgUnsafe(args.projectId).trim() ? stripPgUnsafe(args.projectId).trim() : null;
      const sortBy = args?.sortBy === 'newest' || args?.sortBy === 'oldest' || args?.sortBy === 'relevance' ? args.sortBy : undefined;
      const dedupeByChat = chatId ? false : args?.dedupeByChat !== false;
      const includeCurrentChat = args?.includeCurrentChat === true;
      const includeArchived = args?.includeArchived === true;
      const limit = Math.max(1, Math.min(25, Math.floor(Number(args?.limit) || 8)));
      const offset = Math.max(0, Math.min(200, Math.floor(Number(args?.offset) || 0)));

      const { searchPastChatsWithMeta, scrollPastChatMessages, parseDateBound } = await import('../memory/episodic.service');

      // Shape 1: SCROLL (aroundMessageId ±window with nearest-anchor snapping)
      if (aroundMessageId) {
        if (!chatId) {
          return j({ ok: false, tool: name, reason: 'invalid', message: 'chatId is required alongside aroundMessageId for scroll mode.' });
        }
        if (anchorTimestamp && !parseDateBound(anchorTimestamp, false)) {
          return j({ ok: false, tool: name, reason: 'invalid', message: `Invalid anchorTimestamp "${anchorTimestamp}" — use YYYY-MM-DD or ISO-8601.` });
        }
        const scrolled = await scrollPastChatMessages({
          userId,
          chatId,
          aroundMessageId,
          anchorTimestamp,
          window: scrollWindow,
          includeArchived,
        });
        if (!scrolled.ok) {
          return j({ ok: false, tool: name, mode: 'scroll', reason: 'not_found', message: scrolled.error || 'Unable to scroll that conversation.' });
        }
        return j({
          ok: true,
          tool: name,
          mode: 'scroll',
          chatId: scrolled.chatId,
          chatTitle: scrolled.chatTitle,
          anchorMessageId: scrolled.anchorMessageId,
          requestedAnchorId: scrolled.requestedAnchorId,
          snapped: scrolled.snapped,
          window: scrolled.window,
          messagesBefore: scrolled.messagesBefore,
          messagesAfter: scrolled.messagesAfter,
          count: scrolled.messages.length,
          messages: scrolled.messages,
          ...(scrolled.warning ? { warning: scrolled.warning } : {}),
          message: `Showing ${scrolled.messages.length} message(s) around ${scrolled.anchorMessageId} (±${scrolled.window}).`,
        });
      }

      if (dateFromRaw && !parseDateBound(dateFromRaw, false)) {
        return j({ ok: false, tool: name, reason: 'invalid', message: `Invalid dateFrom "${dateFromRaw}" — use YYYY-MM-DD or ISO-8601.` });
      }
      if (dateToRaw && !parseDateBound(dateToRaw, true)) {
        return j({ ok: false, tool: name, reason: 'invalid', message: `Invalid dateTo "${dateToRaw}" — use YYYY-MM-DD or ISO-8601.` });
      }
      if (query.length === 1) {
        return j({ ok: false, tool: name, reason: 'invalid', message: 'Search query must be at least 2 characters.' });
      }

      const hasAnyFilter = Boolean(chatId || exactPhrase || chatTitle || dateFromRaw || dateToRaw || role !== 'all' || projectId);
      const mode: 'discover' | 'search_in_chat' | 'read' | 'browse' = chatId
        ? (query || exactPhrase ? 'search_in_chat' : 'read')
        : (query ? 'discover' : 'browse');

      const { hits, queryRelaxed, suppressedEchoes } = await searchPastChatsWithMeta({
        userId,
        query: query || null,
        chatId,
        browse: !query && !hasAnyFilter,
        exactPhrase: exactPhrase || null,
        dateFrom: dateFromRaw || null,
        dateTo: dateToRaw || null,
        role,
        chatTitle: chatTitle || null,
        excludeChatId: includeCurrentChat || chatId ? null : (ctx.sessionId || null),
        projectId,
        sortBy: sortBy ?? (mode === 'read' ? 'oldest' : undefined),
        dedupeByChat,
        limit,
        offset,
        includeArchived,
      });
      return j({
        ok: true,
        tool: name,
        mode,
        ...(chatId ? { chatId } : {}),
        ...(query ? { query } : {}),
        ...(queryRelaxed ? { queryRelaxed: true } : {}),
        ...(suppressedEchoes > 0 ? { suppressedEchoes } : {}),
        ...(exactPhrase ? { exactPhrase } : {}),
        ...(dateFromRaw ? { dateFrom: dateFromRaw } : {}),
        ...(dateToRaw ? { dateTo: dateToRaw } : {}),
        ...(role !== 'all' ? { role } : {}),
        ...(offset > 0 ? { offset } : {}),
        count: hits.length,
        results: hits,
        message: hits.length
          ? `Found ${hits.length} matching ${dedupeByChat ? 'conversation(s)' : 'message(s)'}. Use recall_past_chats({ chatId, aroundMessageId }) to scroll around a hit or get_chat_messages({ chatId }) to inspect verbatim.`
          : 'No matching past messages or conversations found.',
      });
    }

    case 'list_learnings': {
      const { listProceduralLearnings } = await import('../memory/procedural-learnings.service');
      const { isAdminUser } = await import('../feedback/feedback.service');
      const scope = String(args?.scope || 'all') as 'all' | ProceduralScopeType;
      const status = String(args?.status || 'all') as 'all' | ProceduralLearningStatus;
      const pid = stripPgUnsafe(String(args?.projectId || '')).trim() || defaultProjectId;
      const out: Record<string, unknown> = {};
      if (scope === 'all' || scope === 'project') {
        if (pid) {
          const access = await deps.platform.getProjectAccess?.(pid, userId).catch(() => null);
          out.project = access ? await listProceduralLearnings('project', pid, { status }) : [];
        } else {
          out.project = [];
        }
      }
      if (scope === 'all' || scope === 'user') {
        out.user = await listProceduralLearnings('user', userId, { status });
      }
      if (scope === 'all' || scope === 'global') {
        // Non-admins may only read approved global learnings (never other users' unapproved proposals).
        const admin = await isAdminUser(userId).catch(() => false);
        const globalStatus: 'all' | ProceduralLearningStatus = admin ? status : 'approved';
        out.global = !admin && status !== 'all' && status !== 'approved'
          ? []
          : await listProceduralLearnings('global', 'instance', { status: globalStatus });
      }
      const total = Object.values(out).reduce<number>((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0);
      return j({ ok: true, tool: name, scope, status, total, learnings: out });
    }

    case 'manage_learning': {
      const {
        PROCEDURAL_LIMITS,
        measureCleanedLearningText,
        upsertProceduralLearning,
        setProceduralLearningStatus,
      } = await import('../memory/procedural-learnings.service');
      const { isAdminUser } = await import('../feedback/feedback.service');
      const action = String(args?.action || '').trim();
      if (!['propose', 'save', 'approve', 'reject'].includes(action)) {
        return j({ ok: false, tool: name, reason: 'invalid', message: 'action must be propose | save | approve | reject.' });
      }
      const defaultScope: ProceduralScopeType = defaultProjectId ? 'project' : 'user';
      const scope = (['project', 'user', 'global'].includes(String(args?.scope || '')) ? String(args.scope) : defaultScope) as ProceduralScopeType;

      // Machine/background runs may only PROPOSE (never directly approve or mutate active rules).
      if (action !== 'propose' && !ctx.userTurnAt) {
        return j({ ok: false, tool: name, reason: 'no_user_turn', message: 'Only a live user turn may save, approve, or reject learnings; machine runs may use action="propose" so the user can review.' });
      }

      let scopeId = userId;
      if (scope === 'global') {
        const admin = await isAdminUser(userId).catch(() => false);
        if (!admin) {
          return j({ ok: false, tool: name, reason: 'forbidden', message: 'Only admins may propose, save, approve, or reject global learnings.' });
        }
        scopeId = 'instance';
      } else if (scope === 'project') {
        const pid = stripPgUnsafe(String(args?.projectId || '')).trim() || defaultProjectId;
        if (!pid) {
          return j({ ok: false, tool: name, reason: 'no_project', message: 'This chat is not in a project — pass projectId or use scope="user".' });
        }
        const access = await deps.platform.getProjectAccess?.(pid, userId).catch(() => null);
        if (!access) return j({ ok: false, tool: name, reason: 'not_found', message: 'Project not found or no access.' });
        if (access.role === 'viewer') return j({ ok: false, tool: name, reason: 'forbidden', message: 'Viewers cannot modify project learnings.' });
        scopeId = pid;
      }

      if (action === 'approve' || action === 'reject') {
        const learningId = String(args?.learningId || '').trim();
        if (!learningId) return j({ ok: false, tool: name, reason: 'invalid', message: 'learningId is required for approve/reject (see list_learnings).' });
        const res = await setProceduralLearningStatus(scope, scopeId, learningId, action === 'approve' ? 'approved' : 'rejected');
        if (!res.ok) return j({ ok: false, tool: name, reason: res.reason, message: res.message });
        return j({
          ok: true,
          tool: name,
          action,
          learning: res.learning,
          ...(res.supersededId ? { supersededId: res.supersededId } : {}),
          message: action === 'approve'
            ? `Approved ${scope} learning "${res.learning.key}" — it is now active in future turns.`
            : `Rejected ${scope} learning "${res.learning.key}".`,
        });
      }

      const trigger = String(args?.trigger || '').trim() || 'general workflow';
      const rule = String(args?.rule || '').trim();
      const key = typeof args?.key === 'string' ? args.key.trim() : undefined;
      const cleanedTrigger = measureCleanedLearningText(trigger);
      if (cleanedTrigger.length > PROCEDURAL_LIMITS.triggerMaxChars) {
        return j({
          ok: false,
          tool: name,
          reason: 'too_long',
          field: 'trigger',
          actualChars: cleanedTrigger.length,
          maxChars: PROCEDURAL_LIMITS.triggerMaxChars,
          message: `Trigger is ${cleanedTrigger.length} chars (max ${PROCEDURAL_LIMITS.triggerMaxChars}). Shorten it to at most ${PROCEDURAL_LIMITS.triggerMaxChars} chars and retry — truncated triggers are refused.`,
        });
      }
      const cleanedRule = measureCleanedLearningText(rule);
      if (cleanedRule.length > PROCEDURAL_LIMITS.ruleMaxChars) {
        return j({
          ok: false,
          tool: name,
          reason: 'too_long',
          field: 'rule',
          actualChars: cleanedRule.length,
          maxChars: PROCEDURAL_LIMITS.ruleMaxChars,
          message: `Rule is ${cleanedRule.length} chars (max ${PROCEDURAL_LIMITS.ruleMaxChars}). Tighten it into a complete, self-contained sentence of at most ${PROCEDURAL_LIMITS.ruleMaxChars} chars and retry — mid-sentence truncation is refused.`,
        });
      }
      const res = await upsertProceduralLearning({
        scopeType: scope,
        scopeId,
        key,
        trigger,
        rule,
        source: action === 'save' ? 'user' : 'tool',
        sourceChatId: ctx.sessionId || null,
        autoApprove: action === 'save',
      });
      if (!res.ok) return j({ ok: false, tool: name, reason: res.reason, message: res.message });
      return j({
        ok: true,
        tool: name,
        action,
        learning: res.learning,
        ...(res.supersededId ? { supersededId: res.supersededId } : {}),
        ...(res.deduplicated ? { deduplicated: true } : {}),
        ...(res.replacedProposed ? { replacedProposed: true } : {}),
        message: res.learning.status === 'approved'
          ? `Saved and activated ${scope} procedural learning "${res.learning.key}": ${res.learning.rule}`
          : res.replacedProposed
            ? `Updated existing proposed ${scope} procedural learning "${res.learning.key}" (${res.learning.id}) — awaiting user approval.`
            : `Proposed ${scope} procedural learning "${res.learning.key}" (${res.learning.id}) — awaiting user approval.`,
      });
    }

    case 'query_knowledge_graph': {
      const query = stripPgUnsafe(String(args?.query || '')).trim();
      if (query.length < 2) {
        return j({ ok: false, tool: name, reason: 'invalid', message: 'Provide a query or entity name of at least 2 characters.' });
      }
      const explicitPid = stripPgUnsafe(String(args?.projectId || '')).trim();
      if (explicitPid) {
        const access = await deps.platform.getProjectAccess?.(explicitPid, userId).catch(() => null);
        if (!access) {
          return j({ ok: false, tool: name, reason: 'not_found', message: 'Project not found or no access.' });
        }
      }
      const pid = explicitPid || defaultProjectId;
      let allowOtherProjects = true;
      if (pid) {
        try {
          const { filterCrossProjectEnabledIds } = await import('../memory/memory-access');
          const enabled = await filterCrossProjectEnabledIds([pid]);
          if (!enabled.includes(pid)) allowOtherProjects = false;
        } catch { /* fail-open on partial test mocks */ }
      }
      const hops = Number(args?.hops) === 2 ? 2 : 1;
      const includeHistory = args?.includeHistory === true;
      const limit = Math.max(1, Math.min(25, Math.floor(Number(args?.limit) || 12)));
      const { queryKnowledgeGraph } = await import('../memory/knowledge-graph.service');
      const res = await queryKnowledgeGraph({
        userId,
        query,
        projectIds: pid ? [pid] : [],
        allowOtherProjects,
        hops,
        includeHistory,
        limit,
      });
      return j({
        ok: true,
        tool: name,
        query,
        entityCount: res.entities.length,
        edgeCount: res.edges.length,
        entities: res.entities,
        edges: res.edges,
        message: res.edges.length
          ? `Found ${res.edges.length} knowledge-graph fact(s) across ${res.entities.length} entity/entities.`
          : 'No matching entities or facts found in the knowledge graph.',
      });
    }

    case 'get_document_outline': {
      let documentId = stripPgUnsafe(String(args?.documentId || '')).trim();
      const documentName = stripPgUnsafe(String(args?.documentName || '')).trim();
      const pid = stripPgUnsafe(String(args?.projectId || '')).trim() || defaultProjectId;
      const prisma = (await import('../../../config/database')).default;

      let doc: { id: string; name: string; projectId: string | null; userId: string; chunkCount: number; charCount: number | null; status?: string | null } | null = null;
      if (documentId) {
        doc = await prisma.projectDocument.findUnique({
          where: { id: documentId },
          select: { id: true, name: true, projectId: true, userId: true, chunkCount: true, charCount: true, status: true },
        }).catch(() => null);
        if (doc && doc.status && doc.status !== 'ready') doc = null;
      } else if (documentName && pid) {
        const access = await deps.platform.getProjectAccess?.(pid, userId).catch(() => null);
        if (!access) {
          return j({ ok: false, tool: name, reason: 'not_found', message: 'Knowledge base document not found.' });
        }
        const docModel: any = prisma.projectDocument;
        if (typeof docModel.findMany === 'function') {
          const candidates = await docModel.findMany({
            where: { projectId: pid, status: 'ready' },
            orderBy: { createdAt: 'desc' },
            take: 200,
            select: { id: true, name: true, projectId: true, userId: true, chunkCount: true, charCount: true, status: true },
          }).catch(() => []);
          const needle = documentName.toLowerCase();
          doc = (candidates as any[]).find((d) => typeof d?.name === 'string' && d.name.toLowerCase().includes(needle)) ?? null;
        } else {
          const { escapeLikeLiteral } = await import('../memory/context-store');
          doc = await prisma.projectDocument.findFirst({
            where: { projectId: pid, name: { contains: escapeLikeLiteral(documentName), mode: 'insensitive' }, status: 'ready' },
            orderBy: { createdAt: 'desc' },
            select: { id: true, name: true, projectId: true, userId: true, chunkCount: true, charCount: true, status: true },
          }).catch(() => null);
        }
        if (doc) documentId = doc.id;
      } else {
        return j({ ok: false, tool: name, reason: 'invalid', message: 'Pass documentId (or documentName inside a project).' });
      }

      if (!doc) {
        return j({ ok: false, tool: name, reason: 'not_found', message: 'Knowledge base document not found.' });
      }
      if (doc.userId !== userId) {
        const access = doc.projectId
          ? await deps.platform.getProjectAccess?.(doc.projectId, userId).catch(() => null)
          : null;
        if (!access) {
          return j({ ok: false, tool: name, reason: 'not_found', message: 'Knowledge base document not found.' });
        }
      }

      const { getDocumentOutline, extractDocumentSections, selectChunksForDocumentSection } = await import('../memory/doc-outline.service');
      let outline = await getDocumentOutline(doc.id);
      let loadedChunks: Array<{ chunkIndex: number; content: string; metadata?: Record<string, unknown> | null }> | null = null;

      // Graceful fallback for documents ingested before Phase 3: synthesize section headings from stored chunks
      if (!outline) {
        const rawChunks = await prisma.projectChunk.findMany({
          where: { documentId: doc.id },
          orderBy: { chunkIndex: 'asc' },
          take: 200,
          select: { chunkIndex: true, content: true, metadata: true },
        }).catch(() => []);
        loadedChunks = (rawChunks as any[]).map((c, idx) => ({
          chunkIndex: typeof c.chunkIndex === 'number' ? c.chunkIndex : idx,
          content: String(c.content || ''),
          metadata: (c.metadata && typeof c.metadata === 'object' ? c.metadata : null) as Record<string, unknown> | null,
        }));
        const combined = loadedChunks.map((c) => c.content).join('\n\n');
        const sections = extractDocumentSections(combined, doc.name);
        outline = {
          documentId: doc.id,
          fileName: doc.name,
          charCount: doc.charCount ?? combined.length,
          sectionCount: sections.length,
          sections,
          createdAt: new Date().toISOString(),
        };
      }

      // PageIndex-style vectorless section drill-down: when `sectionIndex` is
      // supplied, return that section's verbatim chunks directly (bounded).
      const hasSectionIndex = args?.sectionIndex !== undefined && args?.sectionIndex !== null && args?.sectionIndex !== '';
      if (hasSectionIndex) {
        const sectionIndex = Number(args.sectionIndex);
        if (!Number.isInteger(sectionIndex) || sectionIndex < 0 || sectionIndex >= outline.sections.length) {
          return j({
            ok: false,
            tool: name,
            reason: 'invalid',
            message: `sectionIndex ${String(args.sectionIndex)} out of range (document has ${outline.sections.length} section(s), 0..${Math.max(0, outline.sections.length - 1)}).`,
          });
        }
        const targetSection = outline.sections[sectionIndex];
        if (!loadedChunks) {
          const rawChunks = await prisma.projectChunk.findMany({
            where: { documentId: doc.id },
            orderBy: { chunkIndex: 'asc' },
            take: 500,
            select: { chunkIndex: true, content: true, metadata: true },
          }).catch(() => []);
          loadedChunks = (rawChunks as any[]).map((c, idx) => ({
            chunkIndex: typeof c.chunkIndex === 'number' ? c.chunkIndex : idx,
            content: String(c.content || ''),
            metadata: (c.metadata && typeof c.metadata === 'object' ? c.metadata : null) as Record<string, unknown> | null,
          }));
        }
        const sectionChunks = selectChunksForDocumentSection(loadedChunks, targetSection);
        const chunkOffset = Math.max(0, Math.min(500, Math.floor(Number(args?.chunkOffset) || 0)));
        const maxChunks = Math.max(1, Math.min(20, Math.floor(Number(args?.maxChunks) || 8)));
        const MAX_SECTION_CHARS = 24_000;
        const selected: Array<{ chunkIndex: number; page?: number; section?: string; content: string }> = [];
        let charTotal = 0;
        for (const c of sectionChunks.slice(chunkOffset, chunkOffset + maxChunks)) {
          const remaining = MAX_SECTION_CHARS - charTotal;
          if (remaining <= 0) break;
          const content = c.content.length > remaining ? `${c.content.slice(0, remaining)}…` : c.content;
          charTotal += content.length;
          const page = typeof c.metadata?.page === 'number' ? c.metadata.page : undefined;
          const section = typeof c.metadata?.section === 'string' ? c.metadata.section : targetSection.path;
          selected.push({ chunkIndex: c.chunkIndex, ...(page !== undefined ? { page } : {}), section, content });
        }
        const nextChunkOffset = chunkOffset + selected.length;
        const hasMore = nextChunkOffset < sectionChunks.length;
        return j({
          ok: true,
          tool: name,
          documentId: doc.id,
          fileName: doc.name,
          section: {
            index: targetSection.index,
            level: targetSection.level,
            title: targetSection.title,
            path: targetSection.path,
            summary: targetSection.summary,
          },
          totalSectionChunks: sectionChunks.length,
          chunkOffset,
          returnedChunks: selected.length,
          hasMore,
          ...(hasMore ? { nextChunkOffset } : {}),
          chunks: selected,
          message: selected.length
            ? `Returned ${selected.length} of ${sectionChunks.length} chunk(s) for section "${targetSection.path}".${hasMore ? ` Pass chunkOffset=${nextChunkOffset} to read more.` : ''}`
            : `Section "${targetSection.path}" has no stored chunks yet.`,
        });
      }

      return j({
        ok: true,
        tool: name,
        documentId: doc.id,
        fileName: doc.name,
        chunkCount: doc.chunkCount,
        charCount: outline.charCount,
        sectionCount: outline.sectionCount,
        sections: outline.sections.map((s) => ({
          index: s.index,
          level: s.level,
          title: s.title,
          path: s.path,
          summary: s.summary,
        })),
        message: 'Pass sectionIndex to get_document_outline to read any section\'s verbatim chunks directly.',
      });
    }
  }
}
