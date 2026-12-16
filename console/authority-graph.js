// The graph a preflight check attaches: where the agent's grants lead, column by column, with the escalation path marked.
import { h, icon, s } from './ui.js';

const COLUMNS = [
  { title: 'Agent', kinds: ['agent'] }, { title: 'Grant', kinds: ['grant'] }, { title: 'Can write', kinds: ['file'] },
  { title: 'Runs it', kinds: ['workflow'] }, { title: 'Holds', kinds: ['secret', 'token', 'identity'] }, { title: 'Reaches', kinds: ['authority'] },
];
const ICONS = { agent: 'harness', grant: 'shield', file: 'file', workflow: 'play', secret: 'key', token: 'key', identity: 'user', authority: 'cloud' };
const NODE_HEIGHT = 48;
const ROW_HEIGHT = 60;
// A node fills this share of its column, and edges cross the rest. Positions are percentages, so nothing is measured.
const NODE_SHARE = 0.8;

/** Pattern: column graph. Red with a heavier line is the escalation path; everything else is access that was cleared. */
export function authorityGraph(graph) {
  const columns = COLUMNS.map(column => ({ ...column, nodes: graph.nodes.filter(node => column.kinds.includes(node.kind)) })).filter(column => column.nodes.length);
  const escalating = new Set(graph.edges.filter(edge => edge.escalates).flatMap(edge => [edge.from, edge.to]));
  const { positions, width, height } = layout(columns, graph.edges, escalating);
  const edges = [...graph.edges].sort((a, b) => Number(a.escalates) - Number(b.escalates));
  return h('div.agraph', { role: 'group', 'aria-label': 'Access graph' },
    h('div.legend', escalating.size ? h('span', h('span.agraph-key.hot'), 'Escalation path') : null, h('span', h('span.agraph-key'), 'Other access'),
      graph.omitted ? h('span.faint', `${graph.omitted} more not drawn`) : null),
    h('div.agraph-scroll', h('div.agraph-plane', { style: { minWidth: `${columns.length * 150}px` } },
      h('div.agraph-titles', columns.map((column, index) => h('span', { style: { left: `${left(index, columns.length)}%` } }, column.title))),
      h('div.agraph-nodes', { style: { height: `${height}px` } },
        s('svg', { viewBox: `0 0 100 ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
          edges.map(edge => s('path', { d: curve(positions.get(edge.from), positions.get(edge.to), width), class: edge.escalates ? 'hot' : undefined, 'vector-effect': 'non-scaling-stroke' }))),
        graph.nodes.map(node => nodeCard(node, { at: positions.get(node.id), width, hot: escalating.has(node.id) }))))));
}

function nodeCard({ kind, name, detail }, { at, width, hot }) {
  return h(`div.agraph-node${hot ? '.hot' : ''}`, { title: detail ? `${name}\n${detail}` : name, style: { left: `${at.x}%`, top: `${at.y}px`, width: `${width}%`, height: `${NODE_HEIGHT}px` } },
    icon(ICONS[kind] ?? 'box'), h('div', h('div.agraph-name', name), detail ? h('div.agraph-detail', detail) : null));
}

/** Each column is centred. Within it the escalation path comes first, then nodes follow the ones that lead to them, which keeps edges from crossing. */
function layout(columns, edges, escalating) {
  const rows = Math.max(...columns.map(column => column.nodes.length));
  const height = rows * ROW_HEIGHT - (ROW_HEIGHT - NODE_HEIGHT);
  const positions = new Map();
  const order = new Map();
  columns.forEach((column, index) => {
    const sourceOrder = node => {
      const sources = edges.filter(edge => edge.to === node.id && order.has(edge.from)).map(edge => order.get(edge.from));
      return sources.length ? sources.reduce((sum, value) => sum + value, 0) / sources.length : Infinity;
    };
    const sorted = column.nodes.map(node => ({ node, hot: escalating.has(node.id) ? 0 : 1, source: sourceOrder(node) }))
      .sort((a, b) => a.hot - b.hot || (a.source === b.source ? 0 : a.source - b.source));
    const top = (height - (sorted.length * ROW_HEIGHT - (ROW_HEIGHT - NODE_HEIGHT))) / 2;
    sorted.forEach(({ node }, row) => {
      order.set(node.id, row);
      positions.set(node.id, { x: left(index, columns.length), y: top + row * ROW_HEIGHT });
    });
  });
  return { positions, height, width: left(1, columns.length) * NODE_SHARE };
}

/** Where a column starts, in percent, so that the last column's nodes end at the right edge. */
function left(index, count) {
  return index * 100 / (count - 1 + NODE_SHARE);
}

function curve(from, to, width) {
  const start = from.x + width;
  const middle = (start + to.x) / 2;
  const [y1, y2] = [from.y + NODE_HEIGHT / 2, to.y + NODE_HEIGHT / 2];
  return `M${start} ${y1} C${middle} ${y1} ${middle} ${y2} ${to.x} ${y2}`;
}
