import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';

/** Append one line in a single write so concurrent runs can share the destination. */
export function appendTelemetryRecord(path: string, record: object): void {
  const line = Buffer.from(JSON.stringify(record) + '\n');
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!fstatSync(descriptor).isFile()) throw Error('Telemetry destination must be a regular file');
    if (writeSync(descriptor, line) !== line.length) throw Error('Incomplete telemetry write');
  } finally {
    closeSync(descriptor);
  }
}
