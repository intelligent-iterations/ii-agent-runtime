export const strings = (value: unknown): string[] => typeof value === 'string' ? [value] :
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value : [];

export function decodeIamDocument(document: unknown): unknown {
  return typeof document === 'string' ? JSON.parse(decodeURIComponent(document)) : document;
}

export function iamStatements(document: object): unknown[] {
  const statements = (document as { Statement?: unknown }).Statement;
  return Array.isArray(statements) ? statements : [statements];
}
