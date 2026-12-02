import { constants, closeSync, type Stats, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export function requireDirectory(directory: string): string {
  const absolute = resolve(directory);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(absolute) !== absolute || stat.uid !== process.getuid?.()) throw Error('Unsafe artifact directory');
  return absolute;
}
export function readBounded(path: string, maximum: number): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!isOwnedArtifact(stat) || stat.size > maximum || stat.size < 1) throw Error('Invalid artifact file');
    const content = readBoundedDescriptor(descriptor, maximum);
    if (content.length !== stat.size || content.length > maximum) throw Error('Artifact changed during read');
    return content;
  } finally { closeSync(descriptor); }
}

function isOwnedArtifact(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.();
}

/** Read one extra byte so callers can detect a file that grew after their initial stat. */
export function readBoundedDescriptor(descriptor: number, maximum: number): Buffer {
  const buffer = Buffer.alloc(maximum + 1);
  let size = 0;
  while (size < buffer.length) {
    const received = readSync(descriptor, buffer, size, buffer.length - size, null);
    if (received === 0) break;
    size += received;
  }
  return buffer.subarray(0, size);
}
