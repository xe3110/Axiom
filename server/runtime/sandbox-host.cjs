'use strict';
// AXIOM Code Mode sandbox host. Runs in a child process started with `node --permission`
// (no filesystem beyond this file, no network, no child processes, no workers) and
// executes agent code inside a vm context whose only capability is the `axiom` RPC proxy.
const vm = require('node:vm');
const util = require('node:util');

let nextId = 1;
const pending = new Map();
let calls = 0;
let logBytes = 0;
const logs = [];

process.on('message', msg => {
  if (msg.type === 'run') run(msg);
  else if (msg.type === 'rpc-result') {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.value);
    else {
      const err = new Error(msg.error.message);
      err.code = msg.error.code;
      err.name = 'AxiomError';
      p.reject(err);
    }
  }
});

function log(level, args) {
  const line = args.map(a => (typeof a === 'string' ? a : util.inspect(a, { depth: 5, breakLength: 120, maxArrayLength: 50, maxStringLength: 4000 }))).join(' ');
  if (logBytes > 24000) return;
  logBytes += line.length;
  logs.push(level === 'log' ? line : `[${level}] ${line}`);
}

function serialize(v) {
  try {
    const s = JSON.stringify(v === undefined ? null : v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));
    return s && s.length > 60000 ? { truncated: true, preview: s.slice(0, 60000) } : JSON.parse(s ?? 'null');
  } catch {
    return util.inspect(v, { depth: 4 });
  }
}

async function run({ code, functions, maxCalls, cpuTimeoutMs }) {
  const axiom = {};
  for (const name of functions) {
    axiom[name] = (args) => {
      if (++calls > maxCalls) return Promise.reject(Object.assign(new Error(`Execution limit: at most ${maxCalls} axiom calls per program`), { code: 'LIMIT' }));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        // Arguments are copied through IPC; no object references cross the boundary.
        process.send({ type: 'rpc', id, fn: name, args: serialize(args ?? {}) });
      });
    };
  }
  const sandboxConsole = { log: (...a) => log('log', a), info: (...a) => log('info', a), warn: (...a) => log('warn', a), error: (...a) => log('error', a) };
  const context = vm.createContext(
    { axiom: Object.freeze(axiom), console: Object.freeze(sandboxConsole) },
    { name: 'axiom-code-mode', codeGeneration: { strings: false, wasm: false } },
  );
  try {
    const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: 'agent-program.js', lineOffset: -1 });
    const value = await script.runInContext(context, { timeout: cpuTimeoutMs, breakOnSigint: true });
    process.send({ type: 'done', ok: true, value: serialize(value), logs, calls });
  } catch (e) {
    const message = e && e.stack ? String(e.stack).split('\n').filter(l => !l.includes('sandbox-host.cjs') && !l.includes('node:')).slice(0, 6).join('\n') : String(e);
    process.send({ type: 'done', ok: false, error: { name: e && e.name, code: e && e.code, message }, logs, calls });
  }
}

process.send({ type: 'ready' });
