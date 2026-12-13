#!/usr/bin/env node
/**
 * Carbonator — deploys a .mix script into a Morpheus server.
 *
 *   node mixer.js file.mix http://127.0.0.1:5010 --key=dev-key-123
 *   node mixer.js file.mix https://host --auth=auth.json      (Auth0 client credentials)
 *
 * Speaks the contract in ../server/CONTRACT.md:
 *   PUT  /objects/<@id>                 create or replace
 *   GET  /objects/<@id>?full=1          read, including _private
 *   POST /events                        publish an event
 */
import fs from 'node:fs/promises';
import { parseMix } from './parser.js';

// ------------------------------------------------------------------ arguments
const [, , mixPath, serverUrl, ...flags] = process.argv;
if (!mixPath || !serverUrl) {
  console.error('Usage: node mixer.js <file.mix> <server-url> [--key=KEY | --auth=auth.json]');
  process.exit(1);
}
const flag = (name) => {
  const hit = flags.find((f) => f.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : null;
};
const BASE = serverUrl.replace(/\/+$/, '');
const API_KEY = flag('key');
const AUTH_FILE = flag('auth');
const DRY = flags.includes('--dry-run') || flags.includes('--preview');
const TAKE_OWNERSHIP = flags.includes('--take-ownership');
const SCRIPT_ID = flag('script') || mixPath.split('/').pop().replace(/\.mix$/, '');
const RUN_ID = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, 'Z');
const RECORD_ID = `urn:dev:sodea:deploy:${SCRIPT_ID}:${RUN_ID}`;
const RECORD = !DRY && !flags.includes('--no-record');

// ------------------------------------------------------------------ auth
let headers = { 'Content-Type': 'application/ld+json' };

async function obtainToken() {
  const creds = JSON.parse(await fs.readFile(AUTH_FILE, 'utf-8'));
  const res = await fetch(creds.token_url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      audience: creds.audience,
      grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) throw new Error(`OAuth failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

if (AUTH_FILE) {
  const token = await obtainToken();
  headers.Authorization = `Bearer ${token}`;
  console.log('Authenticated with OAuth client credentials');
} else if (API_KEY) {
  headers['X-API-Key'] = API_KEY;
  console.log('Authenticated with the development key');
} else {
  console.error('No credentials: pass --key=… (development) or --auth=auth.json (Auth0)');
  process.exit(1);
}

// ------------------------------------------------------------------ transport
const idUrl = (id, suffix = '') => `${BASE}/objects/${encodeURIComponent(id)}${suffix}`;

async function getObject(id) {
  const res = await fetch(idUrl(id, '?full=1'), { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${id}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function putObject(obj) {
  if (DRY) throw new Error(`refusing to write ${obj['@id']} during a dry run`);
  // every object the mixer writes can name the deployment that last wrote it
  if (RECORD && obj['@id'] !== RECORD_ID) {
    obj._private = { ...(obj._private || {}),
                     lastRun: { script: SCRIPT_ID, runId: RUN_ID, at: new Date().toISOString() } };
  }
  const res = await fetch(idUrl(obj['@id']), {
    method: 'PUT',
    headers,
    body: JSON.stringify(obj),
  });
  if (!res.ok) throw new Error(`PUT ${obj['@id']}: ${res.status} ${await res.text()}`);
  if (obj['@id'] !== RECORD_ID) writes++;      // count writes that landed, not attempts
  return res.json();
}

async function emitEvent({ source, eventType, payload }) {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventType, payload: { source, ...payload } }),
  });
  if (!res.ok) throw new Error(`POST /events: ${res.status} ${await res.text()}`);
  return res.json();
}

// ------------------------------------------------------------------ instructions
async function applyCreate(instr) {
  const body = { ...instr.object };
  if (!body['@context']) body['@context'] = 'https://sodea.org/context/dev';
  if (!body['@type'] && body.type) { body['@type'] = body.type; delete body.type; }
  if (!body['@type']) throw new Error(`Missing @type for ${instr.id}`);
  if (body.fields && typeof body.fields === 'object') { Object.assign(body, body.fields); delete body.fields; }
  body['@id'] = instr.id;
  if (DRY) { console.log(`  would create/replace ${instr.id}`); return; }
  const out = await putObject(body);
  touched.add(instr.id);
  console.log(`  created ${out['@id']} (version ${out.version})`);
}

async function applyUpdate(instr) {
  const obj = await getObject(instr.id);
  if (!obj) throw new Error(`update ${instr.id}: object does not exist`);
  for (const [key, val] of Object.entries(instr.updates)) {
    if (val && typeof val === 'object' && Array.isArray(val.$add)) {
      const current = Array.isArray(obj[key]) ? obj[key] : obj[key] ? [obj[key]] : [];
      for (const item of val.$add) if (!current.includes(item)) current.push(item);
      obj[key] = current;
    } else if (val && typeof val === 'object' && val.$set !== undefined) {
      obj[key] = val.$set;
    } else {
      obj[key] = val;
    }
  }
  if (DRY) { console.log(`  would update ${instr.id}`); return; }
  const out = await putObject(obj);
  console.log(`  updated ${out['@id']} (version ${out.version})`);
}


// ------------------------------------------------------------------ in-place merge
const SERVER_OWNED = new Set(['version', 'lastModified']);
const isRemoval = (v) => isPlain(v) && v.$remove === true;

const isPlain = (v) => v && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const brief = (v) => (v === undefined ? 'absent' : JSON.stringify(v));

// Merge the fields the script declares into the object that is there, keeping
// everything else - observations, versions, hooks a previous deploy added.
function mergeDesired(target, desired, path, changes) {
  for (const [k, v] of Object.entries(desired)) {
    if (SERVER_OWNED.has(k)) continue;
    const p = path ? `${path}.${k}` : k;
    const has = (name) => Object.prototype.hasOwnProperty.call(v, name);

    if (isPlain(v) && has('$keep')) {            // set once, never overwrite
      if (target[k] === undefined) {
        target[k] = clone(v.$keep);
        changes.push({ path: p, from: 'absent', to: brief(v.$keep) });
      }
      continue;
    }
    if (isPlain(v) && has('$add')) {             // append, ignoring duplicates
      const cur = Array.isArray(target[k]) ? target[k] : (target[k] === undefined ? [] : [target[k]]);
      let added = 0;
      for (const item of v.$add) {
        if (!cur.some((x) => JSON.stringify(x) === JSON.stringify(item))) { cur.push(clone(item)); added++; }
      }
      if (added) changes.push({ path: p, from: 'list', to: `+${added}` });
      target[k] = cur;
      continue;
    }
    if (isPlain(v) && has('$set')) {             // replace
      if (JSON.stringify(target[k]) !== JSON.stringify(v.$set)) {
        changes.push({ path: p, from: brief(target[k]), to: brief(v.$set) });
      }
      target[k] = clone(v.$set);
      continue;
    }
    if (isPlain(v)) {                            // nested merge
      if (!isPlain(target[k])) target[k] = {};
      mergeDesired(target[k], v, p, changes);
      continue;
    }
    if (JSON.stringify(target[k]) !== JSON.stringify(v)) {   // scalar or array
      changes.push({ path: p, from: brief(target[k]), to: brief(v) });
      target[k] = clone(v);
    }
  }
}

function computeEnsure(instr, existing) {
  const desired = { ...instr.object };
  if (!desired['@context']) desired['@context'] = 'https://sodea.org/context/dev';
  if (!desired['@type']) throw new Error(`Missing @type for ${instr.id}`);

  // fields this script declares this run; _private is handled by hook/subscribe
  const declared = Object.keys(desired).filter((k) => {
    if (['@id', '@context', '@type', '_private', 'version', 'lastModified'].includes(k)) return false;
    if (isRemoval(desired[k])) return false;
    // $keep fields are initialised once and are runtime data afterwards: the script
    // may create them, but must not gain the right to prune them later.
    if (isPlain(desired[k]) && Object.prototype.hasOwnProperty.call(desired[k], '$keep')) return false;
    return true;
  });

  const target = existing ? clone(existing) : { '@id': instr.id };
  const changes = [];

  // explicit removals first
  for (const [k, v] of Object.entries(desired)) {
    if (!isRemoval(v)) continue;
    delete desired[k];
    if (k in target) {
      changes.push({ path: k, from: brief(target[k]), to: 'removed' });
      delete target[k];
    }
  }

  // prune what this script owned before and no longer declares
  const priv = isPlain(target._private) ? target._private : (target._private = {});
  const owner = priv.managedBy;
  const managedBefore = Array.isArray(priv.managed) ? priv.managed : [];
  const ownedByOther = Boolean(existing && owner && owner !== SCRIPT_ID);

  if (existing && owner === SCRIPT_ID) {
    for (const k of managedBefore) {
      if (declared.includes(k)) continue;
      if (!(k in target)) continue;
      changes.push({ path: k, from: brief(target[k]), to: 'removed (no longer declared)' });
      delete target[k];
    }
  }

  mergeDesired(target, desired, '', changes);

  // the ownership record travels with the object
  const recordChanged = owner !== SCRIPT_ID || JSON.stringify(managedBefore) !== JSON.stringify(declared);
  target._private = { ...priv, managedBy: SCRIPT_ID, managed: declared };
  if (existing && recordChanged) {
    changes.push({ path: '_private.managed',
                   from: owner ? `${owner} [${managedBefore.join(', ')}]` : 'absent',
                   to: `${SCRIPT_ID} [${declared.join(', ')}]` });
  }

  return { target, changes, owner, ownedByOther };
}

async function applyEnsure(instr) {
  const existing = await getObject(instr.id);
  const { target, changes, owner, ownedByOther } = computeEnsure(instr, existing);

  if (ownedByOther) {
    if (!TAKE_OWNERSHIP) {
      throw new Error(`${instr.id} is managed by "${owner}"; pass --take-ownership to take it over`);
    }
    console.log(`  note       taking ${instr.id} over from "${owner}"`);
  }

  if (!existing) {
    if (DRY) { console.log(`  + new      ${instr.id}`); return; }
    const out = await putObject(target);
    touched.add(instr.id);
    console.log(`  created    ${out['@id']} (version ${out.version}) — managed by "${SCRIPT_ID}"`);
    return;
  }
  if (!changes.length) {
    console.log(`  unchanged  ${instr.id} (version ${existing.version}) — no PUT`);
    return;
  }
  for (const c of changes) console.log(`     ~ ${c.path}: ${c.from} → ${c.to}`);
  console.log(`  ${DRY ? 'would update' : 'updated   '} ${instr.id} — ${changes.length} change(s)`);
  if (DRY) return;
  const out = await putObject(target);
  touched.add(instr.id);
  console.log(`  updated    ${out['@id']} (version ${out.version}) — managed by "${SCRIPT_ID}"`);
}

// ------------------------------------------------------------------ verification
// "39 applied" says the mixer ran; this says the server is in the state the script describes.
async function verifyAll() {
  let checked = 0;
  const problems = [];
  for (const instr of instructions) {
    if (instr.type === 'ensure') {
      checked++;
      const current = await getObject(instr.id);
      if (!current) { problems.push(`${instr.id}: missing`); continue; }
      const { changes } = computeEnsure(instr, current);
      if (changes.length) problems.push(`${instr.id}: ${changes.map((c) => c.path).join(', ')}`);
    } else if (instr.type === 'hook') {
      checked++;
      const o = await getObject(instr.id);
      const h = o && o._private && o._private.hooks && o._private.hooks[instr.hook];
      if (!h || h.code !== instr.code) problems.push(`hook "${instr.hook}" on ${instr.id}`);
    } else if (instr.type === 'subscribe') {
      checked++;
      const o = await getObject(instr.id);
      const subs = (o && o._private && o._private.subscriptions) || [];
      const want = JSON.stringify(instr.filter || {});
      if (!subs.some((x) => x.eventType === instr.eventType && JSON.stringify(x.filter || {}) === want)) {
        problems.push(`subscription ${instr.eventType} on ${instr.id}`);
      }
    } else if (instr.type === 'link') {
      checked++;
      const o = await getObject(instr.from);
      const v = o && o[instr.property];
      const list = Array.isArray(v) ? v : v ? [v] : [];
      if (!list.includes(instr.to)) problems.push(`link ${instr.from}.${instr.property} → ${instr.to}`);
    }
  }
  return { checked, problems };
}

async function applyLink(instr) {
  const obj = await getObject(instr.from);
  if (!obj) throw new Error(`link ${instr.from}: object does not exist`);
  const prop = instr.property;
  const current = Array.isArray(obj[prop]) ? obj[prop] : obj[prop] ? [obj[prop]] : [];
  if (current.includes(instr.to)) { console.log(`  unchanged  ${instr.from}.${prop} already -> ${instr.to}`); return; }
  if (DRY) { console.log(`  changed    ${instr.from}.${prop} would -> ${instr.to}`); return; }
  current.push(instr.to);
  obj[prop] = current;
  await putObject(obj);
  touched.add(instr.from);
  console.log(`  linked ${instr.from}.${prop} -> ${instr.to}`);
}

async function applyHook(instr) {
  const obj = await getObject(instr.id);
  if (!obj) throw new Error(`hook ${instr.id}: object does not exist`);
  obj._private = obj._private || {};
  obj._private.hooks = obj._private.hooks || {};
  const currentHook = obj._private.hooks[instr.hook];
  if (currentHook && currentHook.code === instr.code && currentHook.language === instr.language) {
    console.log(`  unchanged  hook ${instr.hook} on ${instr.id} — no PUT`);
    return;
  }
  if (DRY) { console.log(`  changed    hook ${instr.hook} on ${instr.id} (${instr.language})`); return; }
  obj._private.hooks[instr.hook] = { language: instr.language, code: instr.code };
  await putObject(obj);
  touched.add(instr.id);
  console.log(`  hook ${instr.hook} on ${instr.id} (${instr.language})`);
}

async function applySubscribe(instr) {
  const obj = await getObject(instr.id);
  if (!obj) throw new Error(`subscribe ${instr.id}: object does not exist`);
  obj._private = obj._private || {};
  obj._private.subscriptions = obj._private.subscriptions || [];
  const already = obj._private.subscriptions.some(
    (s) => s.eventType === instr.eventType && JSON.stringify(s.filter || {}) === JSON.stringify(instr.filter || {}),
  );
  if (already) { console.log(`  unchanged  ${instr.id} already subscribes to ${instr.eventType}`); return; }
  if (DRY) { console.log(`  changed    ${instr.id} would subscribe to ${instr.eventType}`); return; }
  obj._private.subscriptions.push({ eventType: instr.eventType, filter: instr.filter || {} });
  await putObject(obj);
  touched.add(instr.id);
  console.log(`  ${instr.id} subscribes to ${instr.eventType}`);
}

// ------------------------------------------------------------------ main
const text = await fs.readFile(mixPath, 'utf-8');
const instructions = parseMix(text);
console.log(`${mixPath}: ${instructions.length} instructions → ${BASE}`);
if (instructions.namespace) console.log(`namespace ${instructions.namespace}`);
for (const k of instructions.keys || []) console.log(`  key "${k.key}" → ${k.id}`);
if (DRY) console.log('DRY RUN — nothing will be written');

let applied = 0;
let failed = 0;
let writes = 0;
const touched = new Set();

async function closeRecord(status, extra = {}) {
  if (!RECORD) return;
  try {
    await putObject({
      '@id': RECORD_ID,
      '@context': 'https://sodea.org/context/dev',
      '@type': 'Deployment',
      script: SCRIPT_ID,
      runId: RUN_ID,
      server: BASE,
      planned: instructions.length,
      applied,
      changed: writes,
      failed,
      status,
      startedAt: startedAt,
      finishedAt: new Date().toISOString(),
      ...extra,
    });
  } catch (err) {
    console.error(`  note       could not close the run record: ${err.message}`);
  }
}

const startedAt = new Date().toISOString();
if (RECORD) {
  await putObject({
    '@id': RECORD_ID,
    '@context': 'https://sodea.org/context/dev',
    '@type': 'Deployment',
    script: SCRIPT_ID,
    runId: RUN_ID,
    server: BASE,
    planned: instructions.length,
    status: 'running',
    startedAt,
  });
  console.log(`run ${RUN_ID} recorded as ${RECORD_ID}`);
}
const continueOnError = flags.includes('--continue-on-error');

for (let i = 0; i < instructions.length; i++) {
  const instr = instructions[i];
  try {
    switch (instr.type) {
      case 'create': await applyCreate(instr); applied++; break;
      case 'ensure': await applyEnsure(instr); applied++; break;
      case 'update': await applyUpdate(instr); applied++; break;
      case 'link': await applyLink(instr); applied++; break;
      case 'hook': await applyHook(instr); applied++; break;
      case 'subscribe': await applySubscribe(instr); applied++; break;
      case 'emit':
        if (DRY) { console.log(`  would emit ${instr.eventType}`); }
        else { await emitEvent(instr); console.log(`  emitted ${instr.eventType}`); }
        applied++;
        break;
      case 'watch':
      case 'onChange':
        console.log(`  (${instr.type} is not applicable when deploying; skipped)`);
        break;
      default:
        console.warn(`  unsupported instruction: ${instr.type}`);
    }
  } catch (err) {
    failed++;
    console.error(`  ✗ instruction ${i + 1}/${instructions.length} (${instr.type} ${instr.id || ''}): ${err.message}`);
    if (!continueOnError) {
      console.error(`Stopped after ${applied} applied, ${failed} failed. Re-run with --continue-on-error to push through.`);
      await closeRecord('failed', { stoppedAtInstruction: i + 1 });
      process.exit(1);
    }
  }
}
console.log(`Done: ${applied} instruction(s)${writes ? `, ${writes} write(s)` : ', no writes'}${failed ? `, ${failed} failed` : ''}.`);

if (DRY) {
  console.log('Verification skipped in a dry run — nothing was written.');
} else {
  const { checked, problems } = await verifyAll();
  if (problems.length) {
    console.log(`Verified ${checked} item(s): ${problems.length} drifted`);
    for (const prob of problems) console.log(`  ! ${prob}`);
  } else {
    console.log(`Verified ${checked} item(s): no drift`);
  }
  await closeRecord(failed || problems.length ? 'failed' : 'completed',
                    { verified: checked, drift: problems.length });
  if (failed || problems.length) process.exit(1);
}
