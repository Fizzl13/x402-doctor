'use strict';
// A2A (Agent2Agent, JSON-RPC 2.0, protocol 0.3) on POST /a2a: another agent asks x402 Doctor in A2A instead of MCP or
// HTTP. Each skill is one of Doctor's MCP tools, called in-process on a server built exactly as for POST /mcp, so the
// free limits, the prices, the payments and the signed answers are the same everywhere.
//
// Asking: message/send (or SendMessage) with a data part {"skill": "...", "url": "...", ...the tool's arguments}, or a
// text part that names an x402 URL (then the free quick check runs). tasks/get reads a task back.
//
// Paying (paid skills): the a2a-x402 extension (https://github.com/google-a2a/a2a-x402, v0.1). Without a payment the
// task answers state "input-required" with metadata "x402.payment.status": "payment-required" and
// "x402.payment.required": the x402 PaymentRequired (accepts[] on every network Doctor takes). The client sends a new
// message with the same taskId and metadata "x402.payment.payload": the signed x402 PaymentPayload; Doctor settles it
// exactly as an MCP call would (_meta["x402/payment"]) and answers "completed" with "x402.payment.status":
// "payment-completed" and the settlement in "x402.payment.receipts". Nothing is charged when the check fails.

const crypto = require('node:crypto');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');

const X402_EXTENSION = 'https://github.com/google-a2a/a2a-x402/v0.1';

// Skill id -> MCP tool. The free ones first.
const SKILLS = {
  quick_check: 'x402_quick_check',
  payee_check: 'x402_payee_check',
  concordium_badge_check: 'concordium_badge_check',
  trust_record: 'x402_trust_record',
  facilitator_status: 'x402_facilitator_status',
  preflight: 'x402_preflight',
  preflight_deep: 'x402_preflight_deep',
  diagnose: 'x402_diagnose',
  fix: 'x402_fix',
};

const TASK_TTL_MS = 15 * 60 * 1000;
const MAX_TASKS = 2000;
const tasks = new Map(); // id -> { task, skill, args, at }

function remember(id, entry) {
  const now = Date.now();
  for (const [k, v] of tasks) if (now - v.at > TASK_TTL_MS || tasks.size >= MAX_TASKS) tasks.delete(k); else break;
  tasks.set(id, { ...entry, at: now });
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const newId = () => crypto.randomUUID();

// The URL an agent wrote in plain text, if any.
const urlIn = (text) => (String(text || '').match(/https?:\/\/[^\s"'<>)]+/) || [])[0];

function readMessage(message) {
  const parts = Array.isArray(message && message.parts) ? message.parts : [];
  let data = null;
  let text = '';
  for (const p of parts) {
    if (p && (p.kind === 'data' || p.type === 'data') && p.data && typeof p.data === 'object') data = { ...(data || {}), ...p.data };
    else if (p && typeof p.text === 'string') text += `${p.text}\n`;
  }
  return { data, text };
}

// x402 PaymentRequired in an MCP tool result (structured, or as the JSON text), else null.
function paymentRequiredOf(result) {
  const isPr = (o) => o && typeof o === 'object' && Array.isArray(o.accepts) && o.x402Version !== undefined;
  if (isPr(result && result.structuredContent)) return result.structuredContent;
  for (const c of (result && result.content) || []) {
    if (c && c.type === 'text') {
      try {
        const o = JSON.parse(c.text);
        if (isPr(o)) return o;
        if (o && isPr(o.paymentRequired)) return o.paymentRequired;
      } catch { /* not JSON */ }
    }
  }
  return null;
}

const resultData = (result) => {
  if (result && result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const t = ((result && result.content) || []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
  try { return JSON.parse(t); } catch { return { text: t }; }
};

const textOf = (result) => ((result && result.content) || []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n').slice(0, 2000);

function taskOf({ id, contextId, state, text, data, metadata, artifactName }) {
  const message = text ? { kind: 'message', messageId: newId(), role: 'agent', parts: [{ kind: 'text', text }], taskId: id, contextId, ...(metadata ? { metadata } : {}) } : undefined;
  return {
    kind: 'task',
    id,
    contextId,
    status: { state, timestamp: new Date().toISOString(), ...(message ? { message } : {}) },
    ...(data !== undefined ? { artifacts: [{ artifactId: newId(), name: artifactName || 'result', parts: [{ kind: 'data', data }] }] } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

async function callTool(server, name, args, payment) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'a2a', version: '1' });
  await server.connect(serverSide);
  try {
    await client.connect(clientSide);
    return await client.callTool({ name, arguments: args, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) });
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

/**
 * One A2A JSON-RPC request. `buildServer()` returns a fresh MCP server for this caller (POST /mcp's limits).
 * Returns the JSON-RPC response object.
 */
async function handleA2a(body, buildServer) {
  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return rpcError(body && body.id, -32600, 'Invalid Request: send JSON-RPC 2.0');
  const { id, method, params } = body;

  if (method === 'tasks/get' || method === 'GetTask') {
    const t = tasks.get(params && (params.id || params.name));
    return t ? { jsonrpc: '2.0', id, result: t.task } : rpcError(id, -32001, 'Task not found');
  }
  if (method !== 'message/send' && method !== 'SendMessage') {
    return rpcError(id, -32601, `Method not found: ${method}. x402 Doctor answers message/send and tasks/get.`);
  }

  const message = params && params.message;
  if (!message || typeof message !== 'object') return rpcError(id, -32602, 'Invalid params: message is required');
  const meta = message.metadata || {};
  const payment = meta['x402.payment.payload'] || null;

  // A payment for a task that asked for one: same skill, same arguments.
  const earlier = message.taskId ? tasks.get(message.taskId) : null;
  if (message.taskId && !earlier) return rpcError(id, -32001, 'Task not found (tasks are kept 15 minutes)');
  const taskId = earlier ? message.taskId : newId();
  const contextId = message.contextId || (earlier && earlier.task.contextId) || newId();

  let skill;
  let args;
  if (earlier) {
    ({ skill, args } = earlier);
  } else {
    const { data, text } = readMessage(message);
    skill = String((data && data.skill) || 'quick_check').replace(/-/g, '_');
    args = { ...(data || {}) };
    delete args.skill;
    if (!args.url && !args.urls && skill !== 'facilitator_status') {
      const u = urlIn(text);
      if (u) args.url = u;
    }
  }

  const tool = SKILLS[skill];
  if (!tool) {
    const task = taskOf({ id: taskId, contextId, state: 'failed', text: `Unknown skill "${skill}". Skills: ${Object.keys(SKILLS).join(', ')}. Send a data part {"skill": "...", "url": "..."}.` });
    return { jsonrpc: '2.0', id, result: task };
  }

  let result;
  try {
    result = await callTool(buildServer(), tool, args, payment);
  } catch (err) {
    const task = taskOf({ id: taskId, contextId, state: 'failed', text: `x402 Doctor could not run ${skill}: ${err.message}` });
    remember(taskId, { task, skill, args });
    return { jsonrpc: '2.0', id, result: task };
  }

  const required = paymentRequiredOf(result);
  if (required) {
    const metadata = {
      'x402.payment.status': payment ? 'payment-failed' : 'payment-required',
      'x402.payment.required': required,
      ...(payment ? { 'x402.payment.error': textOf(result) || 'the payment was not accepted' } : {}),
    };
    const task = taskOf({
      id: taskId,
      contextId,
      state: 'input-required',
      text: `${skill} is paid. Sign one of the x402 payment options in x402.payment.required and send it back in a message with this taskId and metadata "x402.payment.payload" (a2a-x402 v0.1). Nothing is charged if the check fails.`,
      metadata,
    });
    remember(taskId, { task, skill, args });
    return { jsonrpc: '2.0', id, result: task };
  }

  if (result && result.isError) {
    // A payment that wasn't taken, and after which there is nothing new to sign (lib/payment-retry.js): its reason.
    const { code, reason } = (payment && result.structuredContent) || {};
    const metadata = code ? { 'x402.payment.status': 'payment-failed', 'x402.payment.error': reason ? `${code}: ${reason}` : code } : undefined;
    const task = taskOf({ id: taskId, contextId, state: 'failed', text: textOf(result) || `${skill} failed`, metadata });
    remember(taskId, { task, skill, args });
    return { jsonrpc: '2.0', id, result: task };
  }

  const settled = result && result._meta && result._meta['x402/payment-response'];
  const metadata = payment ? { 'x402.payment.status': 'payment-completed', 'x402.payment.receipts': settled ? [settled] : [] } : undefined;
  const task = taskOf({ id: taskId, contextId, state: 'completed', data: resultData(result), metadata, artifactName: skill });
  remember(taskId, { task, skill, args });
  return { jsonrpc: '2.0', id, result: task };
}

module.exports = { handleA2a, SKILLS, X402_EXTENSION, paymentRequiredOf, readMessage, _tasks: tasks };
