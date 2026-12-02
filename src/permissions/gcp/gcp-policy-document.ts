export function policyRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function policyMembers(binding: Record<string, unknown>): string[] {
  if (!Array.isArray(binding.members)) return [];
  return binding.members.filter((item: unknown): item is string => typeof item === 'string');
}
