export {};

import { stripNonNullableOptionalNulls, validateArgs } from './json-schema-lite';
import { frameUntrustedMcpOutput } from './user-mcp-tools';
import {
  detectSoftToolError,
  isEmptySearchResult,
  unwrapUntrustedMcpFrame,
} from '../../digby/coding/tool-error-detect';
import { ToolLoopHygieneTracker } from '../../digby/coding/tool-loop-hygiene';

describe('Wave B145: stripNonNullableOptionalNulls', () => {
  const SEND_MESSAGE_SCHEMA = {
    type: 'object',
    properties: {
      userId: { type: 'string' },
      threadId: { type: 'string' },
      payload: {
        type: 'object',
        properties: {
          mimeType: { type: 'string' },
          filename: { type: 'string' },
          body: {
            type: 'object',
            properties: {
              data: { type: 'string' },
              attachmentId: { type: 'string' },
              size: { type: 'integer' },
            },
          },
          parts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                mimeType: { type: 'string' },
                attachmentId: { type: 'string' },
              },
              required: ['mimeType'],
            },
          },
        },
        required: ['mimeType'],
      },
    },
    required: ['userId'],
  };

  it('strips nested optional non-nullable nulls (EnterpriseOps send_message payload.body.attachmentId)', () => {
    const input = {
      userId: 'me',
      threadId: null,
      payload: {
        mimeType: 'text/plain',
        body: { data: 'aGVsbG8=', attachmentId: null, size: 5 },
        parts: [{ mimeType: 'text/plain', attachmentId: null }],
      },
    };
    const out = stripNonNullableOptionalNulls(SEND_MESSAGE_SCHEMA, input);
    expect(out).toEqual({
      userId: 'me',
      payload: {
        mimeType: 'text/plain',
        body: { data: 'aGVsbG8=', size: 5 },
        parts: [{ mimeType: 'text/plain' }],
      },
    });
    // Non-mutating: caller's original object stays intact.
    expect(input.threadId).toBeNull();
    expect(input.payload.body.attachmentId).toBeNull();
    // Cleaned args pass validateArgs cleanly.
    expect(validateArgs(SEND_MESSAGE_SCHEMA, out)).toEqual({ ok: true });
  });

  it('NEVER strips required keys even when null (preserves truthful missing/type validation errors)', () => {
    const CREATE_FILTER_SCHEMA = {
      type: 'object',
      properties: {
        criteria: {
          type: 'object',
          properties: {
            from: { type: 'string' },
            subject: { type: 'string' },
            query: { type: 'string' },
          },
          required: ['from', 'subject', 'query'],
        },
      },
      required: ['criteria'],
    };
    const input = {
      criteria: { from: 'news@example.com', subject: null, query: null },
    };
    const out = stripNonNullableOptionalNulls(CREATE_FILTER_SCHEMA, input);
    expect(out).toBe(input);
    expect(out.criteria).toEqual({ from: 'news@example.com', subject: null, query: null });
  });

  it('preserves explicit null on nullable optional properties (type array, nullable:true, anyOf/oneOf, enum, unconstrained)', () => {
    const NULLABLE_SCHEMA = {
      type: 'object',
      $defs: {
        Nested: {
          type: 'object',
          properties: {
            keepNullable: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            dropNonNullable: { type: 'string' },
          },
        },
      },
      properties: {
        typeArrayNull: { type: ['string', 'null'] },
        openApiNullable: { type: 'string', nullable: true },
        pydanticAnyOf: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        oneOfNull: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
        enumWithNull: { enum: ['open', 'closed', null] },
        unconstrained: { description: 'Accepts anything' },
        strictEnum: { enum: ['open', 'closed'] },
        optionalNested: { anyOf: [{ $ref: '#/$defs/Nested' }, { type: 'null' }] },
        optionalNestedNull: { anyOf: [{ $ref: '#/$defs/Nested' }, { type: 'null' }] },
      },
    };
    const input = {
      typeArrayNull: null,
      openApiNullable: null,
      pydanticAnyOf: null,
      oneOfNull: null,
      enumWithNull: null,
      unconstrained: null,
      strictEnum: null,
      unknownExtra: null,
      optionalNested: { keepNullable: null, dropNonNullable: null },
      optionalNestedNull: null,
    };
    const out = stripNonNullableOptionalNulls(NULLABLE_SCHEMA, input);
    expect(out).toEqual({
      typeArrayNull: null,
      openApiNullable: null,
      pydanticAnyOf: null,
      oneOfNull: null,
      enumWithNull: null,
      unconstrained: null,
      unknownExtra: null,
      optionalNested: { keepNullable: null },
      optionalNestedNull: null,
    });
  });

  it('handles circular $ref and allOf safely without throwing', () => {
    const CIRCULAR_SCHEMA = {
      type: 'object',
      $defs: {
        Node: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            child: { $ref: '#/$defs/Node' },
          },
        },
        Base: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
      allOf: [
        { $ref: '#/$defs/Base' },
        {
          type: 'object',
          properties: {
            note: { type: 'string' },
            tree: { $ref: '#/$defs/Node' },
          },
        },
      ],
    };
    const out = stripNonNullableOptionalNulls(CIRCULAR_SCHEMA, {
      id: null,
      note: null,
      tree: { label: null, child: { label: 'leaf', child: null } },
    });
    expect(out).toEqual({
      id: null,
      tree: { child: { label: 'leaf' } },
    });
  });
});

describe('Wave B145: unwrapUntrustedMcpFrame + detectSoftToolError + isEmptySearchResult + ToolLoopHygieneTracker', () => {
  it('detectSoftToolError detects framed MCP tool_error, rpc_error, server unavailable, and inner soft errors', () => {
    const toolErr = frameUntrustedMcpOutput('{"detail": "Invalid status"}', {
      serverName: 'Linear',
      toolName: 'update_issue',
      kind: 'tool_error',
    });
    expect(unwrapUntrustedMcpFrame(toolErr)).toEqual({
      framed: true,
      headerErrorReason: 'mcp_framed_tool_error',
      innerBody: '{"detail": "Invalid status"}',
    });
    expect(detectSoftToolError(toolErr)).toMatchObject({
      isSoftError: true,
      reason: 'mcp_framed_tool_error',
      extractedText: '{"detail": "Invalid status"}',
    });

    const rpcErr = frameUntrustedMcpOutput('MCP error -32602: Invalid params', {
      serverName: 'Linear',
      toolName: 'update_issue',
      kind: 'rpc_error',
    });
    expect(detectSoftToolError(rpcErr)).toMatchObject({
      isSoftError: true,
      reason: 'mcp_framed_rpc_error',
    });

    const unavail = 'MCP SERVER UNAVAILABLE — "Linear" did not answer update_issue: ECONNREFUSED. Do not retry this turn; tell the user if it matters and continue.';
    expect(detectSoftToolError(unavail)).toMatchObject({
      isSoftError: true,
      reason: 'mcp_server_unavailable',
    });

    // Even a kind:'result' frame carrying a soft error envelope is detected cleanly.
    const innerSoft = frameUntrustedMcpOutput('{"error": "Missing project_id"}', {
      serverName: 'Linear',
      toolName: 'create_issue',
      kind: 'result',
    });
    expect(detectSoftToolError(innerSoft)).toMatchObject({
      isSoftError: true,
      reason: 'json_error_string',
    });

    // Healthy framed data record is NOT flagged as an error.
    const healthy = frameUntrustedMcpOutput('{"id": "ISS-42", "title": "Fix bug"}', {
      serverName: 'Linear',
      toolName: 'get_issue',
      kind: 'result',
    });
    expect(detectSoftToolError(healthy).isSoftError).toBe(false);
  });

  it('isEmptySearchResult & ToolLoopHygieneTracker break empty-search and error-thrashing loops on framed mcp_<slug>_* tools', () => {
    const emptyArr = frameUntrustedMcpOutput('{"results": []}', {
      serverName: 'HR',
      toolName: 'get_hr_service_by_name',
      kind: 'result',
    });
    expect(isEmptySearchResult('mcp_hr_get_hr_service_by_name', emptyArr, { service_name: 'LOA' })).toBe(true);

    const notFoundErr = frameUntrustedMcpOutput(
      '{"type": "value_error.not_found", "loc": ["path", "number"], "msg": "Case HRC0000002 does not exist."}',
      { serverName: 'HR', toolName: 'find_hr_case_by_number', kind: 'tool_error' },
    );
    expect(isEmptySearchResult('mcp_hr_find_hr_case_by_number', notFoundErr, { number: 'HRC0000002' })).toBe(true);

    const filteredPluralEmpty = frameUntrustedMcpOutput('[]', {
      serverName: 'Linear',
      toolName: 'get_issues',
      kind: 'result',
    });
    expect(isEmptySearchResult('mcp_linear_get_issues', filteredPluralEmpty, { query: 'missing' })).toBe(true);
    // Unfiltered plural read is NOT an empty search.
    expect(isEmptySearchResult('mcp_linear_get_issues', filteredPluralEmpty, {})).toBe(false);

    // Server unavailable and RPC errors must NOT be misclassified as empty searches.
    const unavail = 'MCP SERVER UNAVAILABLE — "HR" did not answer find_hr_case_by_number: timeout';
    expect(isEmptySearchResult('mcp_hr_find_hr_case_by_number', unavail, { number: 'HRC0000002' })).toBe(false);
    const rpcErr = frameUntrustedMcpOutput('Invalid params', {
      serverName: 'HR',
      toolName: 'find_hr_case_by_number',
      kind: 'rpc_error',
    });
    expect(isEmptySearchResult('mcp_hr_find_hr_case_by_number', rpcErr, { number: 'HRC0000002' })).toBe(false);

    // End-to-end ToolLoopHygieneTracker check: 3 framed NOT_FOUND lookups emit the empty-search hint.
    const tracker = new ToolLoopHygieneTracker({ emptySearchThreshold: 3, consecutiveErrorThreshold: 3 });
    for (const num of ['HRC0000001', 'HRC0000002']) {
      const obs = tracker.observe('mcp_hr_find_hr_case_by_number', { number: num }, notFoundErr, {
        ok: !detectSoftToolError(notFoundErr).isSoftError,
        isReadOnly: true,
      });
      expect(obs.hint).toBeNull();
    }
    const third = tracker.observe('mcp_hr_find_hr_case_by_number', { number: 'HRC0000003' }, notFoundErr, {
      ok: !detectSoftToolError(notFoundErr).isSoftError,
      isReadOnly: true,
    });
    expect(third.emptySearchStreak).toBe(3);
    expect(third.hint).toContain('3 consecutive searches on "mcp_hr_find_hr_case_by_number"');

    // End-to-end ToolLoopHygieneTracker check: 3 framed write tool_errors emit the consecutive-error hint.
    const writeErr = frameUntrustedMcpOutput('{"detail": "Invalid priority"}', {
      serverName: 'HR',
      toolName: 'update_hr_case',
      kind: 'tool_error',
    });
    let lastWriteHint: string | null = null;
    for (let i = 1; i <= 3; i++) {
      const obs = tracker.observe('mcp_hr_update_hr_case', { id: i }, writeErr, {
        ok: !detectSoftToolError(writeErr).isSoftError,
        isReadOnly: false,
      });
      lastWriteHint = obs.hint;
    }
    expect(lastWriteHint).toContain('"mcp_hr_update_hr_case" has failed 3 consecutive times');
  });
});
