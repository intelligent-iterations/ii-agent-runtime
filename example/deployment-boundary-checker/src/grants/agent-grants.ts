import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { toolCredentialReferences, type ToolDefinition, type ToolGrant } from '@intelligent-iterations/ii-agent-runtime/runtime';
import { ConfigurationError } from '../configuration-error.js';

/** Trusted TypeScript configuration: the agent's tools and grants, built with defineTool/createGrant. */
export interface AgentGrants {
  subject: string;
  tools: readonly ToolDefinition[];
  grants: readonly ToolGrant[];
}

const runtimePackage = '@intelligent-iterations/ii-agent-runtime';
const pathRule = 'Grant paths are exact file paths, up to 256 per grant: no globs (*) and no directories.';
const outsideFolder = (file: string) => `Grants files must be inside this checker folder (for example agents/${basename(file)}) ` +
  `so they use the checker's runtime. Move ${file} there.`;
/** Plain explanations for the mistakes newcomers make in grants files. */
function loadError(file: string, error: unknown): ConfigurationError {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if ((code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') && message.includes(runtimePackage)) return new ConfigurationError(outsideFolder(file));
  if (code === 'TOOL_INVALID_CONSTRAINT') return invalidConstraint(file);
  if (code === 'TOOL_MISSING_RESOURCE_CONSTRAINT') return new ConfigurationError(`${file}: every grant must list repository, branch and path (TOOL_MISSING_RESOURCE_CONSTRAINT).`);
  if (typeof code === 'string' && /^TOOL_[A-Z_]+$/.test(code)) return new ConfigurationError(`${file}: the runtime rejected the tools or grants (${code}). Compare it with agents/broad.ts.`);
  return new ConfigurationError(`${file} failed to load: ${message}`);
}

function invalidConstraint(file: string): ConfigurationError {
  // The runtime names no value; quoted strings containing * are the usual cause.
  const globs = [...new Set([...readFileSync(file, 'utf8').matchAll(/['"`]([^'"`\n]*\*[^'"`\n]*)['"`]/g)].map(match => `'${match[1]}'`))];
  return new ConfigurationError(`${file}: createGrant rejected ${globs.length ? globs.join(', ') : 'a resource list'} (TOOL_INVALID_CONSTRAINT). ` +
    `${pathRule} Repository, branch and path each need at least one exact value.`);
}

/** Load a trusted grants module. It runs as your code, like any configuration file. */
export async function loadAgent(file: string): Promise<AgentGrants> {
  const path = resolve(file);
  if (!existsSync(path)) throw new ConfigurationError(`Grants file ${file} not found.`);
  let module: { default?: AgentGrants; agent?: AgentGrants };
  try { module = await import(pathToFileURL(path).href); } catch (error) { throw loadError(file, error); }
  const agent = module.default ?? module.agent;
  if (!agent || typeof agent.subject !== 'string' || !Array.isArray(agent.tools) || !Array.isArray(agent.grants))
    throw new ConfigurationError(`${file} must export { subject, tools, grants } as its default export`);
  // Tools built by another installed copy of the runtime are not registered with this one.
  try { toolCredentialReferences(agent.tools); } catch { throw new ConfigurationError(outsideFolder(file)); }
  const directory = writablePaths(agent).map(entry => entry.slice(entry.indexOf(':') + 1)).find(path => path.endsWith('/'));
  if (directory) throw new ConfigurationError(`${file}: grant path '${directory}' is a directory. ${pathRule}`);
  return agent;
}

export const writeTools = (agent: AgentGrants) => agent.tools.filter(tool => tool.provider === 'github' && tool.operation === 'contents.write').map(tool => tool.name);
export function writablePaths(agent: AgentGrants): string[] {
  const tools = writeTools(agent);
  return agent.grants.filter(grant => grant.subject === agent.subject && tools.includes(grant.tool)).flatMap(grant =>
    (grant.resources.repository ?? []).flatMap(repository => (grant.resources.branch ?? []).flatMap(branch =>
      (grant.resources.path ?? []).map(path => `${repository}@${branch}:${path}`))));
}
/** The single repository and branch the grants write to, required for a local workflow directory. */
export function singleScope(agent: AgentGrants): { repository: string; branch: string } {
  const scopes = new Set(writablePaths(agent).map(entry => entry.slice(0, entry.indexOf(':'))));
  if (scopes.size !== 1) throw new ConfigurationError('A local workflow directory describes one repository branch; the grants must write to exactly one');
  const [repository, branch] = [...scopes][0]!.split('@') as [string, string];
  return { repository, branch };
}
