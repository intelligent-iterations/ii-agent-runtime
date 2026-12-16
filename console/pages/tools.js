import { navigate, setQuery } from '../app.js';
import { callTester, capabilityList } from '../permissions.js';
import { button, card, cardHead, chip, codeBlock, emptyState, facts, fmt, h, icon, openDialog, pageHead, providerTag, segbar, table, tabs, verdictStatus } from '../ui.js';

export function toolsPage({ workspace, query }) {
  const tab = query.get('tab') ?? 'definitions';
  const head = pageHead({ title: 'Tools and grants' });
  const grants = grantDefinitions(workspace.grants);
  const panels = {
    definitions: () => card(definitionsTable(workspace.tools)),
    grants: () => card(grantsTable(grants, workspace.tools)),
  };
  return [head, tabs([
    { id: 'definitions', label: 'Tools', count: workspace.tools.length },
    { id: 'grants', label: 'Grants', count: grants.length },
  ], tab, value => setQuery('tab', value === 'definitions' ? undefined : value)), (panels[tab] ?? panels.definitions)()];
}

/** A grant as a definition: a tool and the exact values it allows. Sessions that issued the same definition count once. */
export function grantDefinitions(grants) {
  const byDefinition = new Map();
  for (const grant of grants) {
    const key = JSON.stringify([grant.provider ?? '', grant.tool, grant.resources, grant.arguments]);
    const known = byDefinition.get(key);
    if (!known) byDefinition.set(key, { tool: grant.tool, ...(grant.provider ? { provider: grant.provider } : {}), resources: grant.resources, arguments: grant.arguments, runtimes: [...grant.runtimes], lastSeenAt: grant.lastSeenAt });
    else {
      known.runtimes = [...new Set([...known.runtimes, ...grant.runtimes])];
      if (grant.lastSeenAt > known.lastSeenAt) known.lastSeenAt = grant.lastSeenAt;
    }
  }
  return [...byDefinition.values()].sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));
}

function definitionsTable(tools) {
  return table([
    { label: 'Tool', cell: tool => h('div', h('div.primary-text', tool.name), h('div.secondary-text.mono', tool.operation)) },
    { label: 'Provider', cell: tool => providerTag(tool.provider) },
    { label: 'Resource scope', cell: tool => h('div.chips', tool.resourceFields.map(field => chip(field))) },
    { label: 'Credential', cell: tool => tool.credential ? h('span.cell-flex', { style: { maxWidth: '260px' }, title: `${tool.credential.resource} / ${tool.credential.key}` },
      icon('key'), h('span.mono.truncate', { style: { minWidth: 0 } }, `${tool.credential.resource} / ${tool.credential.key}`)) : h('span.faint', 'Not recorded') },
    { label: 'Runtimes', cell: tool => h('div', tool.runtimes.join(', ')) },
    { label: 'Decisions', cell: tool => decisionBar(tool.decisions) },
  ], tools, { onRow: tool => navigate(`#/tools/${encodeURIComponent(tool.id)}`), label: 'Tool definitions',
    empty: emptyState({ iconName: 'tools', title: 'No tool definitions recorded', body: 'Tools appear when a run records its admitted session.' }) });
}

function decisionBar(decisions) {
  const total = decisions.allowed + decisions.refused + decisions.failed;
  if (!total) return h('span.faint', 'No calls');
  return h('div', { style: { display: 'grid', gap: '4px', minWidth: '140px' } },
    segbar([{ label: 'Allowed', value: decisions.allowed, color: verdictStatus.allowed.color }, { label: 'Refused', value: decisions.refused, color: verdictStatus.refused.color },
      { label: 'Failed', value: decisions.failed, color: verdictStatus.failed.color }], { thin: true, label: 'Decisions' }),
    h('span.faint', { style: { fontSize: '12px' } }, `${fmt.int(total)} calls · ${fmt.int(decisions.refused)} refused`));
}

function grantsTable(grants, tools) {
  return table([
    { label: 'Tool', cell: grant => { const tool = tools.find(item => grantedTool(grant, item)); return h('div', h('div.primary-text', grant.tool), tool ? h('div.secondary-text', `${tool.provider} / ${tool.operation}`) : null); } },
    { label: 'Allowed resources', cell: grant => scopeChips(grant.resources) },
    { label: 'Argument constraints', cell: grant => Object.keys(grant.arguments).length ? scopeChips(grant.arguments) : h('span.faint', 'Any valid input') },
    { label: 'Runtimes', cell: grant => h('div', h('div', grant.runtimes.join(', ')), h('div.secondary-text', `Last seen ${fmt.ago(grant.lastSeenAt)}`)) },
  ], grants, { label: 'Grants', empty: emptyState({ iconName: 'shield', title: 'No grants recorded', body: 'Grants appear when a run records its admitted session.' }) });
}

export function scopeChips(constraints) {
  return h('div.chips', Object.entries(constraints).flatMap(([field, values]) => values.slice(0, 4).map(value => chip(String(value), { key: field }))
    .concat(values.length > 4 ? [h('span.faint', { style: { fontSize: '12px' } }, `+${values.length - 4}`)] : [])));
}

/** Whether a grant is for this tool entry: the same name and, when the grant recorded it, the same provider. */
export function grantedTool(grant, tool) {
  return grant.tool === tool.name && (!grant.provider || grant.provider === tool.provider);
}

export function toolPage({ workspace }, id) {
  // An id is provider:name; a bare name, from an older link, opens the first tool of that name.
  const tool = workspace.tools.find(candidate => candidate.id === id) ?? workspace.tools.find(candidate => candidate.name === id);
  if (!tool) return card(emptyState({ iconName: 'tools', title: 'Tool not found', body: `No recorded definition for \u201c${id}\u201d.`, action: button('All tools', { href: '#/tools' }) }));
  const grants = grantDefinitions(workspace.grants.filter(grant => grantedTool(grant, tool)));
  const properties = tool.inputSchema?.properties ?? {};
  const required = new Set(tool.inputSchema?.required ?? []);
  const test = () => openDialog({ title: `Test ${tool.name}`, body: callTester({ tools: [tool], grants, initialTool: tool.name }),
    actions: close => [button('Done', { primary: true, onClick: close })] });
  return [pageHead({ title: tool.name, badge: providerTag(tool.provider), lede: tool.description, meta: [h('span.mono', `${tool.provider} / ${tool.operation}`)],
    actions: grants.length ? [button('Test a call', { iconName: 'play', onClick: test })] : [] }),
  h('div.grid.cols-main',
    h('div.stack',
      card(cardHead('Grants', `${grants.length} recorded`), h('div.card-body.flush', grants.length ? capabilityList({ tools: [tool], grants, usageByTool: { [tool.name]: tool.decisions } }) : emptyState({ iconName: 'shield', title: 'No grants recorded' }))),
      card(cardHead('Inputs'), table([
        { label: 'Field', cell: ([field]) => h('span.mono', field) },
        { label: 'Type', cell: ([, schema]) => h('span.muted', schema.type ?? (schema.enum ? 'enum' : '\u2014')) },
        { label: 'Role', cell: ([field]) => tool.resourceFields.includes(field) ? h('span.pill.info', icon('lock'), 'Resource scope') : h('span.pill', 'Argument') },
        { label: 'Required', cell: ([field]) => required.has(field) ? 'Yes' : h('span.faint', 'No') },
      ], Object.entries(properties), { label: 'Inputs' }))),
    h('div.stack',
      card(cardHead('Definition'), h('div.card-body', facts([['Provider', tool.provider], ['Operation', h('span.mono', tool.operation)], ['Resource fields', h('div.chips', tool.resourceFields.map(field => chip(field)))],
        ['Credential', tool.credential ? h('div', h('div.mono', `${tool.credential.provider} / ${tool.credential.resource}`), h('div.faint', `key ${tool.credential.key} → ${tool.credential.assignment}`)) : 'Not recorded'],
        ['Runtimes', tool.runtimes.map(runtime => h('a', { href: `#/runtimes/${encodeURIComponent(runtime)}`, style: { marginRight: '8px' } }, runtime))], ['Last seen', fmt.ago(tool.lastSeenAt)]]))),
      card(cardHead('Input schema'), h('div.card-body', codeBlock(JSON.stringify(tool.inputSchema, null, 2))))))];
}
