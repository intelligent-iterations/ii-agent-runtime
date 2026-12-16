// What a run was given and used: the steps that prepared and removed its worker, and its model use against its limits.
import { fmt, h, icon, runStatus } from './ui.js';

const STAGES = {
  validated: { done: 'Configuration valid' },
  compiled: { done: 'Compiled' },
  plan: { done: 'Planned', active: 'Planning', failed: 'Plan failed' },
  host: { done: 'Host provisioned', active: 'Provisioning the host', failed: 'Host did not start' },
  worker: { done: 'Worker up', active: 'Starting the worker', failed: 'Worker did not start' },
  isolated: { done: 'Network isolated' },
  teardown: { done: 'Worker removed', active: 'Removing the worker', failed: 'Teardown failed' },
};
const hostTeardown = { done: 'Host destroyed', active: 'Destroying the host', failed: 'Host teardown failed' };
const stateIcon = { done: 'check', failed: 'x', active: 'activity', interrupted: 'minus' };

/** Pattern: step list. Each step says what it established and how long it took, with the run itself in its place between them. */
export function deploymentSteps({ run, insight }, revision) {
  const steps = insight.deployment;
  const hosted = steps.some(step => step.stage === 'host');
  const rows = steps.map(step => {
    const names = step.stage === 'teardown' && hosted ? hostTeardown : STAGES[step.stage] ?? { done: step.stage };
    return { state: step.state, title: step.state === 'interrupted' ? `${names.active ?? names.done}: did not finish` : names[step.state] ?? names.done, meta: stepMeta(step, revision), durationMs: step.durationMs };
  });
  const work = runStep(run, steps);
  if (work) rows.splice(work.index, 0, work.row);
  return h('ol.dsteps', rows.map(row => h(`li.${row.state}`, h('span.dstep-node', icon(stateIcon[row.state])),
    h('div', h('div.dstep-title', row.title), row.meta.length ? h('div.dstep-meta', row.meta) : null),
    h('span.dstep-time', row.durationMs === undefined ? '' : fmt.duration(row.durationMs)))));
}

/** The work itself, from the last worker coming up, isolated, to the first teardown. It has no event of its own: the run's status is its result. */
function runStep(run, steps) {
  const lastWorker = steps.findLastIndex(step => (step.stage === 'worker' || step.stage === 'isolated') && step.state === 'done');
  if (lastWorker < 0) return undefined;
  const { startMs, durationMs } = steps[lastWorker];
  const teardown = steps.slice(lastWorker + 1).find(step => step.stage === 'teardown');
  const end = teardown?.startMs ?? run.durationMs;
  const state = { succeeded: 'done', ended: 'done', started: teardown ? 'done' : 'active' }[run.status] ?? 'failed';
  return { index: lastWorker + 1, row: { state, title: `Run ${runStatus[run.status]?.label.toLowerCase() ?? run.status}`, meta: [h('span.mono', { title: run.runId }, fmt.shortId(run.runId))],
    durationMs: end === undefined ? undefined : Math.max(0, end - startMs - (durationMs ?? 0)) } };
}

function stepMeta({ stage, details }, revision) {
  const digest = (name, value) => value ? h('span', `${name} `, h('span.mono', { title: value }, fmt.digest(value))) : null;
  const resources = [details.isolation, details.cpu && `${details.cpu} CPU`, details.memoryMiB && fmt.memory(Number(details.memoryMiB)),
    details.timeoutSeconds && `${fmt.duration(Number(details.timeoutSeconds) * 1000)} limit`];
  const meta = { validated: [revision ? `revision ${revision}` : null, digest('digest', details.configurationDigest)], compiled: [details.provider, details.files && h('span.mono', details.files)],
    plan: [digest('plan', details.planDigest)], host: [details.provider, details.location], worker: resources, teardown: ['after the run'] }[stage]
    ?? Object.values(details).map(value => h('span.mono', value));
  return meta.filter(Boolean).flatMap((item, index) => index ? [' · ', item] : [item]);
}

/** The run's model use against the limits its journal names. Undefined when it names none. */
export function usageLimits({ run, insight }) {
  const { usage } = insight;
  const rows = [limitRow('Requests', usage.modelRequests, run.limits?.maxModelRequests, fmt.int),
    limitRow('Cost reserved', usage.reservedMicrousd, run.limits?.maxModelCostMicrousdPerRun, fmt.usd)].filter(Boolean);
  return rows.length ? rows : undefined;
}

function limitRow(label, used, limit, format) {
  return Number.isSafeInteger(limit) && limit > 0 ? { label, used: used ?? 0, limit, format } : undefined;
}

/** Pattern: meter. The numbers carry the value; the bar shows how close the run came, and reaching the limit is said in words. */
export function limitMeters(rows) {
  return rows.map(({ label, used, limit, format }) => {
    const reached = used >= limit;
    return h('div.limit', h('div.limit-head', h('span', label), reached ? h('span.pill.warning', icon('alert'), 'Limit reached') : null, h('span.num', `${format(used)} of ${format(limit)}`)),
      h('div.meter', { role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': String(limit), 'aria-valuenow': String(Math.min(used, limit)) },
        h('i', { style: { width: `${Math.min(100, used / limit * 100)}%` } })));
  });
}
