import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';

/** Append one line in a single write so concurrent runs can share the destination. */
export function appendTelemetryRecord(path: string, record: object): void {
  appendTelemetryLine(path, Buffer.from(JSON.stringify(record) + '\n'));
}

export function appendTelemetryLine(path: string, line: Buffer, { requirePrivate = false } = {}): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw Error('Telemetry destination must be a regular file');
    if (requirePrivate && (info.mode & 0o077)) throw Error('The run history file must be private');
    if (writeSync(descriptor, line) !== line.length) throw Error('Incomplete telemetry write');
  } finally {
    closeSync(descriptor);
  }
}
