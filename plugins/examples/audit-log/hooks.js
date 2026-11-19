'use strict';

/**
 * audit-log — the reference Digby plugin (docs/PLUGINS.md).
 *
 * One afterToolCall hook that writes a single JSON line per tool call to the
 * backend log through ctx.log. It records WHICH tool ran, in which run / step /
 * role, the NAMES of the arguments (never their values — they can hold file
 * contents, messages or secrets) and the size of the result the model reads.
 *
 * It returns undefined, so the result is unchanged: an observe-only hook.
 * Plain CommonJS, no dependencies — copy this folder into the instance's plugin
 * directory and enable it in Admin → Settings → Plugins.
 */

function afterToolCall(ctx, call, result) {
  ctx.log('info', JSON.stringify({
    event: 'tool_call',
    plugin: ctx.plugin,
    runId: ctx.runId,
    sessionId: ctx.sessionId,
    kind: ctx.kind,
    role: ctx.role,
    step: ctx.step,
    tool: call.name,
    argNames: Object.keys(call.args).sort(),
    resultChars: typeof result === 'string' ? result.length : 0,
  }));
  return undefined;
}

module.exports = { afterToolCall };
