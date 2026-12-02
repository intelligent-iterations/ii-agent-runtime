import { RESOURCE_TYPES } from './cloud-logging-query.js';
import { cloudLoggingErrors } from './cloud-logging-tool.js';
import type { CloudLoggingScope } from '../runtime.js';

export function describeLoggingGrant(settings: CloudLoggingScope) {
  return `Grant: ${cloudLoggingErrors.name} → projects/${settings.project}, ${settings.resourceType} ${RESOURCE_TYPES[settings.resourceType]}="${settings.resource}"` +
    (settings.logView ? `, read through ${settings.logView}` : '');
}
