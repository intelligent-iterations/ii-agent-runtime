import type { ToolOperationDefinition } from '../tool-session.js';
import { nameSchema, operationSchema } from '../tool-input-schema.js';

export function gcpComputeDefinitions() {
  const instanceOperation = (id: string): ToolOperationDefinition => ({
    provider: 'gcp',
    id,
    description: id,
    resourceFields: ['project', 'zone', 'instance'],
    inputSchema: operationSchema({ project: nameSchema, zone: nameSchema, instance: nameSchema }),
  });
  return {
    listInstances: {
      provider: 'gcp',
      id: 'compute.instances.list',
      description: 'compute.instances.list',
      resourceFields: ['project', 'zone'],
      inputSchema: operationSchema({ project: nameSchema, zone: nameSchema }),
    },
    getInstance: instanceOperation('compute.instances.get'),
    deleteInstance: instanceOperation('compute.instances.delete'),
  } satisfies Record<'listInstances' | 'getInstance' | 'deleteInstance', ToolOperationDefinition>;
}
