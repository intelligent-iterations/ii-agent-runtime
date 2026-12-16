// Permission views: what an agent can do, why a call is allowed, and which indirect paths preflight found.
import { authorityGraph } from './authority-graph.js';
import { button, callout, checkMeaning, checkPill, checkStatus, chip, emptyState, fmt, h, icon, isUninspected, providerTag, segbar, verdictStatus, fill } from './ui.js';

/**
 * Mirrors the SDK's grant rule: a call is allowed only when one grant for the tool matches every resource
 * field and every argument constraint exactly. There are no wildcards and grants never combine.
 */
export function explainCall(grants, toolName, args) {
  const candidates = grants.filter(grant => grant.tool === toolName);
  const clauses = candidates.map(grant => ({ grant, checks: [
    ...Object.entries(grant.resources).map(([field, values]) => clauseCheck('resource', field, values, args)),
    ...Object.entries(grant.arguments ?? {}).map(([field, values]) => clauseCheck('argument', field, values, args)),
  ] }));
  const winner = clauses.find(clause => clause.checks.every(check => check.ok));
  return { allowed: Boolean(winner), winner, clauses, noGrant: !candidates.length };
}

function clauseCheck(kind, field, values, args) {
  const supplied = args[field];
  return { kind, field, values, supplied, ok: supplied !== undefined && supplied !== '' && values.map(String).includes(String(supplied)) };
}

/** Pattern: consent-style capability list with scope chips, credential reference and granted-vs-used counts. */
export function capabilityList({ tools, grants, usageByTool = {}, onTest }) {
  if (!tools.length) return emptyState({ iconName: 'shield', title: 'No tool access recorded',
    body: 'No recorded run of this runtime admitted a tool session. A run records it when admitToolSession accepts the session.' });
  return h('div', tools.map(tool => {
    const toolGrants = grants.filter(grant => grant.tool === tool.name);
    const usage = usageByTool[tool.name] ?? { allowed: 0, refused: 0, failed: 0 };
    const total = usage.allowed + usage.refused + usage.failed;
    return h('div.capability',
      h('div',
        h('div.cap-title', h('strong', tool.name), providerTag(tool.provider), h('span.cap-op', tool.operation)),
        tool.description ? h('div.muted', { style: { fontSize: '13px', marginTop: '3px' } }, tool.description) : null,
        toolGrants.length ? toolGrants.map((grant, index) => grantScope(grant, toolGrants.length > 1 ? index + 1 : undefined)) :
          h('div.scope-grid', h('span.label', 'Scope'), h('span.muted', 'No grant: every call is refused.')),
        tool.credential ? h('div.scope-grid', h('span.label', 'Credential'), h('div.chips', chip(`${tool.credential.provider} / ${tool.credential.resource} / ${tool.credential.key}`, { ref: true, iconName: 'key' }),
          h('span.faint', { style: { fontSize: '12.5px' } }, `injected as ${tool.credential.assignment}`))) : null),
      h('div.usage-col',
        total ? [h('span', h('strong.num', fmt.int(total)), ' calls recorded'),
          segbar([{ label: 'Allowed', value: usage.allowed, color: verdictStatus.allowed.color }, { label: 'Refused', value: usage.refused, color: verdictStatus.refused.color },
            { label: 'Failed', value: usage.failed, color: verdictStatus.failed.color }], { label: `${tool.name} decisions` }),
          h('span', usage.refused ? h('span', { style: { color: 'var(--critical-text)' } }, `${fmt.int(usage.refused)} refused`) : 'None refused')]
          : h('span.pill.outline', icon('clock'), 'Granted, never called'),
        onTest ? button('Test a call', { small: true, ghost: true, iconName: 'play', onClick: () => onTest(tool) }) : null));
  }));
}

function grantScope(grant, number) {
  const rows = [
    ...Object.entries(grant.resources).map(([field, values]) => [`${field}`, values, 'resource']),
    ...Object.entries(grant.arguments ?? {}).map(([field, values]) => [`${field}`, values, 'argument']),
  ];
  return h('div.scope-grid', number ? [h('span.label', `Grant ${number}`), h('span')] : null,
    rows.map(([field, values, kind]) => [h('span.label', kind === 'argument' ? `${field} (argument)` : field), h('div.chips', values.map(value => chip(String(value))))]));
}

/** Pattern: decision explainer. Shows the verdict, then each grant clause the call was compared with. */
export function callTester({ tools, grants, initialTool }) {
  const root = h('div.verdict');
  let toolName = initialTool ?? tools[0]?.name;
  const values = {};
  const render = () => {
    const tool = tools.find(candidate => candidate.name === toolName);
    const fields = tool ? Object.keys(tool.inputSchema?.properties ?? Object.fromEntries(tool.resourceFields.map(field => [field, {}]))) : [];
    fill(root,
      h('div.fields',
        h('div.field.wide', h('label', { for: 'tester-tool' }, 'Tool'), h('select.select#tester-tool', { on: { change: event => { toolName = event.target.value; prefill(); render(); } } },
          tools.map(candidate => h('option', { value: candidate.name, selected: candidate.name === toolName }, `${candidate.name} \u2014 ${candidate.provider} / ${candidate.operation}`)))),
        fields.map(field => {
          const input = h('input.input.mono', { id: `tester-${field}`, value: values[field] ?? '', placeholder: suggestion(grants, toolName, field) ?? 'value',
            on: { input: event => { values[field] = event.target.value; renderVerdict(); } } });
          return h('div.field', h('label', { for: `tester-${field}` }, field, tool.resourceFields.includes(field) ? h('span.optional', 'resource') : h('span.optional', 'argument')), input);
        })),
      h('div', { 'data-verdict': '' }));
    renderVerdict();
    function renderVerdict() {
      const slot = root.querySelector('[data-verdict]');
      if (!tool || !slot) return;
      fill(slot, verdictView(explainCall(grants, tool.name, values), tool));
    }
  };
  /** Start from the first granted values so the verdict reads "allowed"; changing any field shows what is refused. */
  function prefill() {
    for (const key of Object.keys(values)) delete values[key];
    const tool = tools.find(candidate => candidate.name === toolName);
    for (const field of Object.keys(tool?.inputSchema?.properties ?? {}).concat(tool?.resourceFields ?? [])) {
      const value = suggestion(grants, toolName, field);
      if (value !== undefined) values[field] = value;
    }
  }
  prefill();
  render();
  return root;
}

function suggestion(grants, toolName, field) {
  const grant = grants.find(candidate => candidate.tool === toolName);
  const values = grant?.resources[field] ?? grant?.arguments?.[field];
  return values?.[0] !== undefined ? String(values[0]) : undefined;
}

function verdictView(result, tool) {
  const head = result.allowed
    ? h('div.verdict-head.allow', icon('shieldCheck'), `Allowed \u2014 a grant for ${tool.name} covers these inputs`)
    : h('div.verdict-head.deny', icon('shieldX'), `Refused \u2014 ${result.noGrant ? `no grant for ${tool.name}` : 'no single grant matches every field'}`);
  const clauses = result.clauses.map((clause, index) => h('div.card', { style: { padding: '12px 14px', boxShadow: 'none' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } }, h('strong', `Grant ${index + 1}`),
      clause === result.winner ? h('span.pill.good', icon('check'), 'Decided this call') : clause.checks.every(check => check.ok) ? null : h('span.pill', icon('minus'), 'Does not match')),
    h('ul.reasons', clause.checks.map(check => h('li', h('span', { class: check.ok ? 'ok' : 'no' }, icon(check.ok ? 'check' : 'x')),
      h('span', h('span.mono', check.field), check.kind === 'argument' ? ' (argument) ' : ' ',
        check.supplied === undefined || check.supplied === '' ? 'is missing. Allowed: ' : [h('span.mono', JSON.stringify(String(check.supplied))), check.ok ? ' is in the allowed set ' : ' is not in the allowed set '],
        h('span.chips', { style: { display: 'inline-flex', verticalAlign: 'middle' } }, check.values.slice(0, 6).map(value => chip(String(value)))),
        check.values.length > 6 ? ` +${check.values.length - 6} more` : null))))));
  return h('div.verdict', head, ...clauses,
    h('p.faint', { style: { fontSize: '12.5px', margin: 0 } }, 'Evaluated in your browser against the recorded grants with the SDK rule: exact values, deny by default, one complete grant must match. Input-schema validation and credential expiry also apply at run time.'));
}

/** Pattern: findings list first, path on drill-down. Unknown and not-applicable never look like clear. */
/**
 * A preflight report: coverage first, then findings and unknown checks opened with what they mean and what to do,
 * then clear and not-applicable checks. `admission` ('admitted' | 'refused' | 'unknown') says what the run's admission did, and
 * `admissionChecks` ({ required?, failed? }) what it recorded, so an unknown check can say whether it blocked the run.
 * `focusCheck` opens and scrolls to one check.
 */
export function preflightView(report, { emptyBody, admission = 'unknown', admissionChecks, focusCheck } = {}) {
  if (!report) return h('div', { style: { padding: '14px 16px' } }, callout('', 'minus', h('div', h('strong', 'No preflight recorded. '), checkMeaning.missing.means,
    h('div', { style: { marginTop: '4px' } }, emptyBody ?? checkMeaning.missing.action))));
  const order = { finding: 0, unknown: 1, clear: 2, 'not-applicable': 3 };
  const severity = { high: 0, warning: 1, info: 2 };
  const checks = [...report.checks].sort((a, b) => order[a.status] - order[b.status] || severity[a.severity] - severity[b.severity]);
  const counts = status => report.checks.filter(check => check.status === status).length;
  const expired = report.expiresAt < Date.now();
  const rows = checks.map(check => checkRow(check, { admission, admissionChecks, open: check.status === 'finding' || (check.status === 'unknown' && !isUninspected(check)) || check.id === focusCheck }));
  if (focusCheck) setTimeout(() => rows.find(row => row.dataset.check === focusCheck)?.scrollIntoView({ block: 'nearest' }), 50);
  return h('div',
    h('div', { style: { display: 'grid', gap: '12px', padding: '14px 16px', borderBottom: '1px solid var(--border)' } },
      coverageBanner(report, counts, rows),
      h('div.head-meta', { style: { marginTop: 0 } },
        h('span', icon('clock'), `Evaluated ${new Date(report.evaluatedAt).toLocaleString()}`),
        h('span', icon(expired ? 'alert' : 'clock'), `${expired ? 'Expired' : 'Expires'} ${new Date(report.expiresAt).toLocaleString()}`),
        h('span', icon('link'), h('span.mono', fmt.digest(report.configurationDigest))))),
    rows);
}

function coverageBanner(report, counts, rows) {
  const findings = counts('finding');
  const unknown = report.checks.filter(check => check.status === 'unknown');
  const summary = `${findings} ${findings === 1 ? 'finding' : 'findings'} · ${unknown.length} unknown · ${counts('clear')} clear · ${counts('not-applicable')} not applicable.`;
  const jump = check => h('a', { href: '#', on: { click: event => { event.preventDefault(); rows.find(row => row.dataset.check === check.id)?.scrollIntoView({ block: 'nearest' }); } } },
    h('span.mono', check.id));
  if (findings) return callout('critical', 'alert', h('div', h('strong', 'Findings need review. '), summary, h('div', { style: { marginTop: '4px' } }, checkMeaning.finding.action)));
  const unchecked = unknown.filter(isUninspected);
  const undecided = unknown.filter(check => !isUninspected(check));
  const list = checks => checks.flatMap((check, index) => [index ? ', ' : '', jump(check)]);
  const below = unknown.length === 1 ? ' It is explained below, with what to do.' : ' Each one is explained below, with what to do.';
  if (unchecked.length && !undecided.length && unchecked.length === report.checks.length) {
    const providers = unchecked.map(check => check.provider).join(', ');
    return callout('warning', 'help', h('div', h('strong', 'Nothing was checked. '),
      `No inspector for the ${providers} ${unchecked.length === 1 ? 'provider' : 'providers'} was passed to preflightTools, so preflight did not look at what the granted tools can reach.`,
      h('div', { style: { marginTop: '4px' } }, unchecked.length === 1 ? 'The report holds one placeholder check, ' : 'The report holds placeholder checks: ', list(unchecked), '.', below)));
  }
  if (unknown.length) return callout('warning', 'help', h('div', h('strong', 'Assessment incomplete. '), summary,
    h('div', { style: { marginTop: '4px' } },
      undecided.length ? [undecided.length === 1 ? 'Preflight could not decide ' : 'Preflight could not decide these checks: ', list(undecided), '. '] : null,
      unchecked.length ? ['No inspector ran for ', unchecked.map(check => check.provider).join(', '), ' (', list(unchecked), '). '] : null,
      below.trim())));
  if (report.coverage === 'partial') return callout('warning', 'help', h('div', h('strong', 'Partial coverage. '), summary,
    h('div', { style: { marginTop: '4px' } }, 'Every check that ran was decided, but the report does not claim to cover everything that was granted. Treat it as incomplete, not as a clean result.')));
  return callout('good', 'shieldCheck', h('div', h('strong', 'No findings in supported checks. '), summary, h('div', { style: { marginTop: '4px' } }, checkMeaning.clear.action)));
}

function checkRow(check, { admission, admissionChecks, open }) {
  const row = h('div.check-row', { dataset: { check: check.id } });
  const label = text => h('div.faint', { style: { fontSize: '12px', marginBottom: '4px' } }, text);
  const unknown = check.status === 'unknown';
  const uninspected = isUninspected(check);
  const meaning = checkMeaning[uninspected ? 'uninspected' : check.status];
  const body = h('div.check-body', { hidden: !open },
    h(`div.check-meaning.${check.status}`, h('div', h('strong', `${uninspected ? 'Not checked' : checkStatus[check.status].label}. `), meaning.means), h('div.muted', meaning.action)),
    unknown && !uninspected ? h('div', label('Why the inspector could not decide'), check.limitations.length
      ? h('ul.reasons', check.limitations.map(item => h('li', h('span.muted', icon('help')), h('span', item))))
      : h('span.faint', 'The inspector did not record a reason. Check what it reads from the provider named on this check.')) : null,
    unknown || check.status === 'finding' ? h('div', label('Effect on this run'), h('span', admissionNote(check, admission, admissionChecks))) : null,
    unknown ? h('div', label('To resolve'), h('ol.steps',
      uninspected
        ? h('li', 'Add an inspector for ', h('code', check.provider), ' to the inspectors you pass to ', h('code', 'preflightTools'), '. It decides what these tools can reach.')
        : h('li', `Give the ${check.provider} inspector the evidence it needs, usually read access to the resource it could not see.`),
      uninspected
        ? h('li', 'Run again. The inspector\'s own checks replace this placeholder.')
        : h('li', 'Run again. The check becomes clear or a finding once it can be decided.'),
      h('li', 'Or accept the gap: leave ', h('code', check.id), ' out of the required checks you pass to ', h('code', 'admitToolSession'), `. The console keeps showing it as ${uninspected ? 'not checked' : 'unknown'}.`))) : null,
    check.graph ? h('div.check-wide', label('Where the access leads'), authorityGraph(check.graph)) : null,
    check.path.length ? h('div', label(check.graph ? 'The same path in words' : 'Authority path'), authorityPath(check)) : null,
    check.tools.length ? h('div', h('span.faint', 'Tools '), h('span.chips', { style: { display: 'inline-flex' } }, check.tools.map(tool => chip(tool)))) : null,
    check.evidence.length ? h('div', label('Evidence'),
      h('ul.reasons', check.evidence.map(item => h('li', h('span.muted', icon('file')), h('span', h('span.mono', item.resource),
        h('span.faint', [item.source, Number.isFinite(item.observedAt) ? `observed ${new Date(item.observedAt).toLocaleString()}` : null].filter(Boolean).map(part => ` · ${part}`))))))) : null,
    !unknown && check.limitations.length ? h('div', label('Limits of this check'),
      h('ul.reasons', check.limitations.map(item => h('li', h('span.muted', icon('help')), h('span', item))))) : null);
  const toggle = h('button.check-head', { type: 'button', 'aria-expanded': String(Boolean(open)), on: { click: () => {
    const opening = body.hidden;
    body.hidden = !opening;
    toggle.setAttribute('aria-expanded', String(opening));
    row.classList.toggle('open', opening);
  } } }, checkPill(check), h('div', { style: { minWidth: 0 } }, h('div', { style: { fontWeight: 500 } }, check.summary), h('div.mono.faint', check.id)),
  providerTag(check.provider), icon('chevron'));
  // The chevron is the toggle's last element; a pill's icon can also be a last child, so it is not searched for.
  toggle.lastElementChild?.classList.add('chev');
  if (open) row.classList.add('open');
  row.append(toggle, body);
  return row;
}

/**
 * Admission accepts only clear and not-applicable results for the checks the application requires (all of them by default).
 * Where admission recorded its required or failed checks the note says so; otherwise it says what the journal implies.
 */
function admissionNote(check, admission, { required, failed } = {}) {
  const result = check.status === 'unknown' ? 'is unknown' : 'has a finding';
  const list = ids => ids.length ? ids.join(', ') : 'none';
  const ran = check.status === 'unknown' ? 'The agent ran without it being decided.' : 'The agent ran with this access.';
  if (admission === 'refused') {
    if (failed?.includes(check.id)) return `Admission refused this run because this required check ${result}.`;
    if (failed) return `Admission refused this run because of ${list(failed)}. This check was not one of the reasons.`;
    return `Admission refused this run. A required check that ${result} refuses admission, so this check may be the reason.`;
  }
  if (admission === 'admitted') return required
    ? `The run was admitted because this check was not required (required checks: ${list(required)}). ${ran}`
    : `The run was admitted anyway, so the application did not require this check. ${ran}`;
  return `The journal does not show whether admission ran. By default every check is required, and a check that ${result} refuses admission.`;
}

/** Pattern: step chain. The first hop is the granted tool; the last hop is the reachable authority. */
export function authorityPath(check) {
  return h('div.path', { role: 'list', 'aria-label': 'Authority path' }, check.path.map((step, index) => h('div.hop', { role: 'listitem' },
    index ? h('span.hop-arrow', icon('arrow')) : null,
    h(`div.hop-node${index === 0 ? '.start' : ''}${index === check.path.length - 1 && check.status === 'finding' ? `.end${check.severity === 'high' ? '' : '.warning'}` : ''}`,
      h('span.step', index === 0 ? 'Granted' : index === check.path.length - 1 ? 'Reachable' : `Step ${index + 1}`), h('span', step)))));
}
