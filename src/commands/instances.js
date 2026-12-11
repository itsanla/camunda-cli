import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Client, parseVariableFlags, resolveDefinition } from '../client.js';
import { requireConfig } from '../config.js';
import { readProcess } from '../bpmn.js';
import { reportNextState, suggestCompletion } from '../followup.js';
import * as out from '../output.js';

export async function instancesCommand(options) {
  const client = new Client(requireConfig());

  if (options.history) {
    const query = { maxResults: options.limit ?? 30, sortBy: 'startTime', sortOrder: 'desc' };
    if (options.key) query.processDefinitionKey = options.key;
    if (options.tenant) query.tenantIdIn = options.tenant;
    if (options.businessKey) query.processInstanceBusinessKey = options.businessKey;
    if (options.state) query[options.state] = true;

    const rows = await client.historyProcessInstances(query);
    if (out.isJsonMode()) return out.json(rows);
    if (rows.length === 0) return out.note('No instances match.');
    out.table(
      ['ID', 'DEFINITION', 'STARTED', 'DURATION', 'STATE'],
      rows.map((i) => [
        i.id,
        out.truncate(i.processDefinitionKey, 34),
        out.formatDateTime(i.startTime),
        out.formatDuration(i.durationInMillis),
        out.stateLabel(i.state),
      ])
    );
    return out.note(`\n${rows.length} instance(s), history`);
  }

  const query = { maxResults: options.limit ?? 50 };
  if (options.key) query.processDefinitionKey = options.key;
  if (options.businessKey) query.businessKey = options.businessKey;
  if (options.tenant) query.tenantIdIn = options.tenant;
  if (options.withIncident) query.withIncident = true;

  const instances = await client.processInstances(query);
  if (out.isJsonMode()) return out.json(instances);
  if (instances.length === 0) return out.note('No running instances match.');

  out.table(
    ['ID', 'DEFINITION', 'BUSINESS KEY', 'TENANT'],
    instances.map((i) => [i.id, i.definitionId.split(':')[0], i.businessKey ?? '-', i.tenantId ?? '-'])
  );
  out.note(`\n${instances.length} running instance(s)`);
}

// Shows where the instance is now rather than only what it is. The activity-instance
// tree is the live token position; history alone cannot tell you that.
export async function instanceCommand(id, options) {
  const client = new Client(requireConfig());

  const [historic, variables, tree, incidents, tasks] = await Promise.all([
    client.historyProcessInstance(id),
    client.historyVariableInstances({ processInstanceId: id, maxResults: 200 }),
    client.activityInstanceTree(id).catch(() => null),
    client.incidents({ processInstanceId: id }).catch(() => []),
    client.tasks({ processInstanceId: id }).catch(() => []),
  ]);

  if (out.isJsonMode()) return out.json({ instance: historic, variables, activityTree: tree, incidents, tasks });

  out.heading(`Instance ${historic.id}`);
  out.kv([
    ['definition', `${historic.processDefinitionKey} v${historic.processDefinitionVersion}`],
    ['state', out.stateLabel(historic.state)],
    ['business key', historic.businessKey ?? '-'],
    ['tenant', historic.tenantId ?? '-'],
    ['started', out.formatDateTime(historic.startTime)],
    ['ended', historic.endTime ? out.formatDateTime(historic.endTime) : '-'],
    ['duration', out.formatDuration(historic.durationInMillis)],
    ['started by', historic.startUserId ?? '-'],
    ['delete reason', historic.deleteReason ?? ''],
  ]);

  const waiting = tree ? flattenTree(tree).filter((n) => n.activityType !== 'processDefinition') : [];
  if (waiting.length > 0) {
    out.line('\nCurrently at');
    out.table(
      null,
      waiting.map((n) => [`  ${n.activityId}`, n.activityType, n.activityName ?? '', (n.incidentIds ?? []).length ? 'has incident' : ''])
    );
  } else if (historic.state === 'ACTIVE') {
    out.note('\nActive but not sitting at any activity (it may be between transitions).');
  }

  if (tasks.length > 0) {
    out.line('\nOpen tasks');
    out.table(null, tasks.map((t) => [`  ${t.id}`, out.truncate(t.name, 34), t.assignee ?? 'unassigned']));
  }

  if (incidents.length > 0) {
    out.line('');
    out.problem(`${incidents.length} open incident(s). Run: camunda diagnose ${id}`);
  }

  if (variables.length > 0) {
    out.line('\nVariables');
    out.table(
      null,
      variables.map((v) => [`  ${v.name}`, v.type, out.truncate(JSON.stringify(v.value), 70)])
    );
  } else {
    out.note('\nNo variables set on this instance.');
  }
}

export async function startCommand(keyOrId, options) {
  const client = new Client(requireConfig());
  const def = await resolveDefinition(client, keyOrId, options);
  const variables = parseVariableFlags(options.var);

  const result = await client.startByDefinitionId(def.id, {
    businessKey: options.businessKey,
    variables,
  });

  if (out.isJsonMode() && options.noWait) return out.json(result);

  out.line(`Started ${def.key} v${def.version} as instance ${result.id}`);
  if (result.businessKey) out.note(`business key ${result.businessKey}`);
  if (options.noWait) return;

  // A start returning 200 only means the engine accepted it. Anything marked async runs
  // after the response, so both a failure and the first user task appear a moment later
  // rather than in this reply.
  const next = await reportNextState(client, result.id, { wait: options.wait ?? 1200 });
  if (next.failed) process.exitCode = 1;
  else if (next.tasks.length === 1) {
    out.note(await suggestCompletion(client, next.tasks[0], readProcess));
  }
}

// Takes either one id or a whole definition's worth of instances. Testing a model leaves
// a trail of instances behind, and clearing them one confirmation at a time is enough
// friction that they tend to get left running instead.
export async function cancelCommand(id, options) {
  const client = new Client(requireConfig());

  if (!id && !options.key) {
    throw new Error('Give an instance id, or --key <definitionKey> to cancel every running instance of one process.');
  }

  let targets;
  if (id) {
    targets = [id];
  } else {
    const query = { processDefinitionKey: options.key, maxResults: 1000 };
    if (options.tenant) query.tenantIdIn = options.tenant;
    if (options.businessKey) query.businessKey = options.businessKey;
    const found = await client.processInstances(query);
    targets = found.map((i) => i.id);
    if (targets.length === 0) return out.note(`No running instances of ${options.key}.`);
  }

  if (!options.yes) {
    const rl = createInterface({ input: stdin, output: stdout });
    const what =
      targets.length === 1
        ? `Force-terminating ${targets[0]}`
        : `Force-terminating all ${targets.length} running instances of ${options.key}`;
    const expect = targets.length === 1 ? targets[0] : String(targets.length);
    const answer = await rl.question(
      `${what} cannot be undone (they end as EXTERNALLY_TERMINATED, not COMPLETED).\nType "${expect}" to confirm: `
    );
    rl.close();
    if (answer.trim() !== expect) return out.note('Aborted, that did not match.');
  }

  let done = 0;
  const failures = [];
  for (const target of targets) {
    try {
      await client.deleteProcessInstance(target, { reason: options.reason });
      done++;
    } catch (err) {
      failures.push(`${target}: ${err.message}`);
    }
  }

  out.line(`Terminated ${done} instance(s).`);
  for (const f of failures) out.problem(`  ${f}`);
  if (failures.length > 0) process.exitCode = 1;
}

// AlurKerja runs each workspace on two tenants, "<Name>" for Live and "<Name> (TEST)" for
// Test. remove clears the Test one unless --live is given, and a tenant id of the other kind
// is refused rather than used, so the flag alone decides which side gets deleted.
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_SUFFIX = /\s*\(TEST\)\s*$/i;
const isTestTenant = (t) => TEST_SUFFIX.test(t.name ?? '');
const workspaceSlug = (name) =>
  String(name ?? '')
    .replace(TEST_SUFFIX, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

async function resolveTenant(client, workspace, live) {
  const side = live ? 'Live' : 'Test';
  if (TENANT_ID.test(workspace)) {
    const [tenant] = await client.tenants({ id: workspace });
    if (!tenant) throw new Error(`No tenant with id ${workspace}.`);
    if (isTestTenant(tenant) === live) {
      throw new Error(
        live
          ? `${workspace} is "${tenant.name}", a Test tenant. Drop --live to clear it.`
          : `${workspace} is "${tenant.name}", a Live tenant. remove only clears it with --live.`
      );
    }
    return tenant;
  }

  const wanted = workspaceSlug(workspace);
  const all = await client.tenants({ maxResults: 1000 });
  const matches = all.filter((t) => isTestTenant(t) !== live && workspaceSlug(t.name) === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const list = matches.map((t) => `  ${t.id}  ${t.name}`).join('\n');
    throw new Error(`"${workspace}" matches ${matches.length} ${side} tenants. Pass the tenant id instead:\n${list}`);
  }
  // The engine only knows tenant names, and a workspace slug does not always follow its
  // name (the "new-workspace" slug runs on "Telco (TEST)").
  throw new Error(`No ${side} tenant named like "${workspace}". Find it with: camunda tenants -s <name>, then pass its id.`);
}

// Settles on end of input too. Without that, a script with nothing on stdin leaves the prompt
// pending and node exits 0 silently, which reads like success. An empty line is skipped and
// the question asked again: an Enter typed while the engine was still answering sits in the
// terminal and would otherwise be read as the answer, aborting a prompt nobody has seen.
async function ask(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  const closed = new Promise((resolve) => rl.once('close', () => resolve(null)));
  let answer = '';
  while (answer === '') {
    answer = await Promise.race([rl.question(question), closed]);
    if (answer === null) break;
    answer = answer.trim();
  }
  rl.close();
  if (answer === null) out.line('');
  return answer ?? '';
}

async function deleteInstances(client, ids, bar, label) {
  let removed = 0;
  let gone = 0;
  const failures = [];
  for (const id of ids) {
    try {
      await client.deleteProcessInstance(id, { skipSubprocesses: true });
      removed++;
    } catch (err) {
      // Two tasks can share an instance with a parent that was deleted first.
      if (err.status === 404) gone++;
      else failures.push(`${id}: ${err.body?.message || err.message}`);
    }
    bar?.tick(label);
  }
  return { removed, gone, failures };
}

// Clears every open task assigned to one person in a workspace by deleting the instance each
// task belongs to. Repeated test runs fill a tester's inbox faster than cancelling them one
// request at a time in the App can empty it.
export async function removeCommand(first, second, options) {
  // One argument is the assignee, swept across every workspace. Two keep the older
  // <workspace> <assignee> form, which clears a single workspace.
  if (second === undefined) return removeEverywhere(first, options);
  if (options.active) {
    throw new Error('--active only applies when removing across every workspace: camunda remove <assignee> --active.');
  }
  if (options.all || options.except?.length) {
    throw new Error('--all and --except only apply when removing across every workspace: camunda remove <assignee> --all --except <workspace>.');
  }
  return removeInWorkspace(first, second, options);
}

async function removeInWorkspace(workspace, assignee, options) {
  const client = new Client(requireConfig());
  const live = Boolean(options.live);
  const tenant = await resolveTenant(client, workspace, live);

  const tasks = await client.tasks({ tenantIdIn: tenant.id, assignee });
  const instanceIds = [...new Set(tasks.map((t) => t.processInstanceId).filter(Boolean))].sort();

  if (out.isJsonMode() && options.dryRun) return out.json({ tenant, live, assignee, tasks, instanceIds });

  out.heading(`${tenant.name}  ${tenant.id}${live ? '  LIVE' : ''}`);
  out.kv([['assignee', assignee]]);
  if (tasks.length === 0) return out.note(`\nNo open tasks assigned to ${assignee}.`);

  const perName = new Map();
  for (const t of tasks) perName.set(t.name ?? '(unnamed)', (perName.get(t.name ?? '(unnamed)') ?? 0) + 1);
  out.line(`\n${tasks.length} open task(s) across ${instanceIds.length} instance(s)`);
  out.table(
    ['TASKS', 'NAME'],
    [...perName].sort((a, b) => b[1] - a[1]).map(([name, count]) => [String(count), out.truncate(name, 60)])
  );

  if (options.dryRun) return out.note('\nDry run, nothing deleted.');

  if (live) {
    // --yes does not cover this prompt: these are real requests, and a flag carried over from
    // a Test command line should not be enough to delete them.
    out.line('');
    for (const l of out.wrap(
      `WARNING: "${tenant.name}" is a LIVE tenant. These are real requests, not test data. ` +
        `Deleting them ends each request for everyone involved in it and cannot be undone.`
    )) out.problem(l);
    const answer = await ask(`Are you sure? Type the tenant name "${tenant.name}" to delete ${instanceIds.length} instance(s): `);
    if (answer !== tenant.name) return out.note('Aborted, that did not match.');
  } else if (!options.yes) {
    const expect = String(instanceIds.length);
    const answer = await ask(`\nDeleting ${expect} instance(s) cannot be undone. Type "${expect}" to confirm: `);
    if (answer !== expect) return out.note('Aborted, that did not match.');
  }

  const bar = out.progress(instanceIds.length);
  const { removed, gone, failures } = await deleteInstances(client, instanceIds, bar);
  bar.done();
  const left = await client.tasks({ tenantIdIn: tenant.id, assignee });

  if (out.isJsonMode()) {
    return out.json({ tenant, live, assignee, removed, alreadyGone: gone, failures, remainingTasks: left.length });
  }
  out.line(`\nDeleted ${removed} instance(s).${gone ? ` ${gone} were already gone.` : ''}`);
  for (const f of failures) out.problem(`  ${f}`);
  if (left.length > 0) out.warn(`${left.length} task(s) still assigned to ${assignee}.`);
  else out.note(`No open tasks left for ${assignee}.`);
  if (failures.length > 0) process.exitCode = 1;
}

// Same clean-up as above, for every workspace at once. A workspace named in --except is left
// alone on both its tenants. An --except entry that matches nothing is an error rather than
// being ignored, since a typo there would delete the workspace it was meant to protect.
// Running instances this person started. The engine records that in three places that do not
// always agree: the process starter, and the "requestor" and "initiator" variables AlurKerja
// forms fill in. Any of them counts, so none of the person's requests is missed.
async function initiatedInstances(client, person) {
  const found = new Map();
  const add = (list) => list.forEach((i) => found.set(i.id, { id: i.id, tenantId: i.tenantId }));
  const started = await client.historyProcessInstances({ active: true, startedBy: person, maxResults: 5000 });
  add(started);
  for (const name of ['requestor', 'initiator']) {
    add(await client.processInstances({ active: true, variables: `${name}_eq_${person}`, maxResults: 5000 }));
  }
  return [...found.values()];
}

async function removeEverywhere(assignee, options) {
  const client = new Client(requireConfig());
  if (options.live && options.all) throw new Error('--all already covers LIVE, drop --live.');
  const sides = options.all ? [false, true] : [Boolean(options.live)];

  const tenants = await client.tenants({ maxResults: 1000 });
  const skip = new Set();
  for (const entry of options.except ?? []) {
    const hits = tenants.filter((t) => t.id === entry || workspaceSlug(t.name) === workspaceSlug(entry));
    if (hits.length === 0) throw new Error(`--except "${entry}" matches no workspace. Find it with: camunda tenants -s <name>`);
    for (const t of hits) skip.add(t.id);
  }

  const byId = new Map(tenants.map((t) => [t.id, t]));
  const groups = new Map();
  for (const task of await client.tasks({ assignee })) {
    const tenant = byId.get(task.tenantId);
    if (!tenant || skip.has(tenant.id) || !sides.includes(!isTestTenant(tenant))) continue;
    if (!groups.has(tenant.id)) groups.set(tenant.id, { tenant, live: !isTestTenant(tenant), tasks: [] });
    groups.get(tenant.id).tasks.push(task);
  }
  const initiated = new Map();
  if (options.active) {
    for (const i of await initiatedInstances(client, assignee)) {
      const tenant = byId.get(i.tenantId);
      if (!tenant || skip.has(tenant.id) || !sides.includes(!isTestTenant(tenant))) continue;
      if (!groups.has(tenant.id)) groups.set(tenant.id, { tenant, live: !isTestTenant(tenant), tasks: [] });
      if (!initiated.has(tenant.id)) initiated.set(tenant.id, new Set());
      initiated.get(tenant.id).add(i.id);
    }
  }
  const found = [...groups.values()]
    .map((g) => {
      const ids = new Set(g.tasks.map((t) => t.processInstanceId).filter(Boolean));
      const own = initiated.get(g.tenant.id) ?? new Set();
      own.forEach((id) => ids.add(id));
      return { ...g, initiated: own.size, instanceIds: [...ids].sort() };
    })
    .sort((a, b) => a.live - b.live || a.tenant.name.localeCompare(b.tenant.name));

  if (out.isJsonMode() && options.dryRun) {
    return out.json({ assignee, except: [...skip], tenants: found.map(({ tenant, live, tasks, initiated, instanceIds }) => ({ tenant, live, tasks, ...(options.active ? { initiated } : {}), instanceIds })) });
  }

  const scope = options.all ? 'LIVE and TEST' : options.live ? 'LIVE' : 'TEST';
  out.heading(`${assignee}  every workspace, ${scope}`);
  if (skip.size > 0) out.kv([['except', [...skip].map((id) => byId.get(id).name).sort().join(', ')]]);
  if (found.length === 0) return out.note(`\nNo ${options.active ? 'open tasks or active instances for' : 'open tasks assigned to'} ${assignee}.`);

  const total = found.reduce((n, g) => n + g.instanceIds.length, 0);
  const liveTotal = found.filter((g) => g.live).reduce((n, g) => n + g.instanceIds.length, 0);
  out.line(`\n${found.reduce((n, g) => n + g.tasks.length, 0)} open task(s) across ${total} instance(s) in ${found.length} tenant(s)`);
  out.table(
    ['TENANT', 'SIDE', 'TASKS', ...(options.active ? ['STARTED'] : []), 'INSTANCES'],
    found.map((g) => [
      out.truncate(g.tenant.name, 50), g.live ? 'LIVE' : 'TEST', String(g.tasks.length),
      ...(options.active ? [String(g.initiated)] : []), String(g.instanceIds.length),
    ])
  );

  if (options.dryRun) return out.note('\nDry run, nothing deleted.');

  if (liveTotal > 0) {
    // --yes does not cover this prompt, same as remove --live for one workspace.
    out.line('');
    for (const l of out.wrap(
      `WARNING: ${liveTotal} of these instance(s) are in LIVE tenants. They are real requests, not test data. ` +
        `Deleting them ends each request for everyone involved in it and cannot be undone.`
    )) out.problem(l);
    const answer = await ask(`Type "${total}" to delete ${total} instance(s), ${liveTotal} of them LIVE: `);
    if (answer !== String(total)) return out.note('Aborted, that did not match.');
  } else if (!options.yes) {
    const answer = await ask(`\nDeleting ${total} instance(s) cannot be undone. Type "${total}" to confirm: `);
    if (answer !== String(total)) return out.note('Aborted, that did not match.');
  }

  const results = [];
  const bar = out.progress(total);
  for (const g of found) {
    results.push({ tenant: g.tenant, live: g.live, ...(await deleteInstances(client, g.instanceIds, bar, g.tenant.name)) });
  }
  bar.done();
  const left = (await client.tasks({ assignee })).filter((t) => groups.has(t.tenantId));
  const removed = results.reduce((n, r) => n + r.removed, 0);
  const gone = results.reduce((n, r) => n + r.gone, 0);
  const failures = results.flatMap((r) => r.failures.map((f) => `${r.tenant.name}: ${f}`));

  if (out.isJsonMode()) return out.json({ assignee, results, removed, alreadyGone: gone, failures, remainingTasks: left.length });
  out.line(`\nDeleted ${removed} instance(s).${gone ? ` ${gone} were already gone.` : ''}`);
  for (const f of failures) out.problem(`  ${f}`);
  if (left.length > 0) out.warn(`${left.length} task(s) still assigned to ${assignee}.`);
  else out.note(`No open tasks left for ${assignee}.`);
  if (failures.length > 0) process.exitCode = 1;
}

export async function varsCommand(id, options) {
  const client = new Client(requireConfig());

  if (options.history) {
    const details = await client.historyDetails({
      processInstanceId: id,
      type: 'variableUpdate',
      maxResults: options.limit ?? 200,
      sortBy: 'time',
      sortOrder: 'asc',
    });
    if (out.isJsonMode()) return out.json(details);
    if (details.length === 0) {
      out.note('No variable updates recorded. This needs the engine history level at FULL.');
      return;
    }
    out.table(
      ['TIME', 'VARIABLE', 'TYPE', 'REV', 'VALUE'],
      details.map((d) => [
        out.formatDateTime(d.time),
        d.variableName,
        d.variableType,
        String(d.revision ?? ''),
        out.truncate(JSON.stringify(d.value), 50),
      ])
    );
    return;
  }

  const variables = await client.historyVariableInstances({ processInstanceId: id, maxResults: 500 });
  if (out.isJsonMode()) return out.json(variables);
  if (variables.length === 0) return out.note('No variables on this instance.');
  out.table(
    ['NAME', 'TYPE', 'VALUE'],
    variables.map((v) => [v.name, v.type, out.truncate(JSON.stringify(v.value), 80)])
  );
}

function flattenTree(node, acc = []) {
  acc.push(node);
  for (const c of node.childActivityInstances ?? []) flattenTree(c, acc);
  for (const t of node.childTransitionInstances ?? []) acc.push({ ...t, activityType: 'transition' });
  return acc;
}
