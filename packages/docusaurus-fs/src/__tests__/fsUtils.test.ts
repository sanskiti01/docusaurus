/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fs as queuedFs} from '../fs';
import {getFileOperationConcurrency} from '../queue';
import {
  pathExists,
  outputFile,
  readFilePrefix,
  readJSON,
  realpath,
} from '../fsUtils';

const isCaseInsensitiveFileSystem = await pathExists(__filename.toUpperCase());

async function createTmpDir() {
  return fs.mkdtempDisposable(
    path.join(await fs.realpath(tmpdir()), 'docusaurus-fsUtils-'),
  );
}

describe('pathExists', () => {
  it('returns true for existing files and directories', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.txt');
    await fs.writeFile(filePath, 'content');
    await expect(pathExists(filePath)).resolves.toBe(true);
    await expect(pathExists(dir.path)).resolves.toBe(true);
  });

  it('returns false for missing paths', async () => {
    await using dir = await createTmpDir();
    await expect(pathExists(path.join(dir.path, 'missing'))).resolves.toBe(
      false,
    );
    await expect(
      pathExists(path.join(dir.path, 'missing/nested/file.txt')),
    ).resolves.toBe(false);
  });
});

describe('outputFile', () => {
  it('creates missing parent directories', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'a/b/c/file.txt');
    await outputFile(filePath, 'content');
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('content');
  });

  it('overwrites existing files', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.txt');
    await outputFile(filePath, 'content 1');
    await outputFile(filePath, 'content 2');
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('content 2');
  });

  it('writes buffers', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'dir/file.bin');
    await outputFile(filePath, Buffer.from([0, 1, 2]));
    await expect(fs.readFile(filePath)).resolves.toEqual(
      Buffer.from([0, 1, 2]),
    );
  });

  it('writes through fs.writeFile, so that tests can spy on it', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'dir/file.txt');
    using writeFile = vi.spyOn(fs, 'writeFile');
    await outputFile(filePath, 'content');
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(
      filePath,
      'content',
      undefined,
    );
  });
});

describe('readJSON', () => {
  it('reads JSON', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.json');
    await fs.writeFile(filePath, '{"a": 1, "b": [true, null]}');
    await expect(readJSON(filePath)).resolves.toEqual({a: 1, b: [true, null]});
  });

  it('ignores a leading UTF-8 BOM', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.json');
    await fs.writeFile(filePath, '\uFEFF{"a": 1}');
    await expect(readJSON(filePath)).resolves.toEqual({a: 1});
  });

  it('throws an error with the relative path, caused by the parse error', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.json');
    await fs.writeFile(filePath, '{"a": ');
    const error = (await readJSON(filePath).catch(
      (err: unknown) => err,
    )) as Error;
    expect(error.message).toContain('Failed to read JSON file at ');
    expect(error.message).toContain(path.relative(process.cwd(), filePath));
    expect(error.cause).toBeInstanceOf(SyntaxError);
  });

  it('throws an error with the relative path, caused by the read error', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'missing.json');
    const error = (await readJSON(filePath).catch(
      (err: unknown) => err,
    )) as Error;
    expect(error.message).toContain(path.relative(process.cwd(), filePath));
    expect(error.cause).toMatchObject({code: 'ENOENT'});
  });
});

describe('realpath', () => {
  it('resolves symlinks', async () => {
    await using dir = await createTmpDir();
    const targetPath = path.join(dir.path, 'target');
    const linkPath = path.join(dir.path, 'link');
    await fs.mkdir(targetPath);
    await fs.symlink(targetPath, linkPath, 'junction');
    await expect(realpath(linkPath)).resolves.toBe(targetPath);
    await expect(realpath(path.join(linkPath, '..', 'link'))).resolves.toBe(
      targetPath,
    );
  });

  // Unlike fs/promises realpath() that would return ".../MixedCase"
  it.skipIf(!isCaseInsensitiveFileSystem)(
    'keeps the path casing on case-insensitive file systems',
    async () => {
      await using dir = await createTmpDir();
      await fs.mkdir(path.join(dir.path, 'MixedCase'));
      const lowerCasePath = path.join(dir.path, 'mixedcase');
      await expect(realpath(lowerCasePath)).resolves.toBe(lowerCasePath);
    },
  );

  it('rejects for missing paths', async () => {
    await using dir = await createTmpDir();
    await expect(
      realpath(path.join(dir.path, 'missing')),
    ).rejects.toMatchObject({code: 'ENOENT'});
  });
});

describe('readFilePrefix', () => {
  function expectExactUint8Array(
    result: Uint8Array,
    expected: Uint8Array,
  ): void {
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(result)).toBe(false);
    expect(result.byteOffset).toBe(0);
    expect(result.buffer.byteLength).toBe(result.byteLength);
    expect(result).toEqual(expected);
  }

  it('reads up to maxBytes as an exact-sized Uint8Array when larger', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.bin');
    await fs.writeFile(filePath, '0123456789');
    const result = await readFilePrefix(filePath, 4);
    expectExactUint8Array(result, new Uint8Array(Buffer.from('0123')));
  });

  it('reads the entire file when size is at most maxBytes or maxBytes is Infinity', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.bin');
    await fs.writeFile(filePath, 'hello');
    const expected = new Uint8Array(Buffer.from('hello'));
    expectExactUint8Array(await readFilePrefix(filePath, 5), expected);
    expectExactUint8Array(await readFilePrefix(filePath, 100), expected);
    expectExactUint8Array(await readFilePrefix(filePath, Infinity), expected);
  });

  it('returns an exact empty Uint8Array for empty files and maxBytes=0', async () => {
    await using dir = await createTmpDir();
    const emptyPath = path.join(dir.path, 'empty.bin');
    const nonEmptyPath = path.join(dir.path, 'non-empty.bin');
    await fs.writeFile(emptyPath, '');
    await fs.writeFile(nonEmptyPath, 'content');
    expectExactUint8Array(
      await readFilePrefix(emptyPath, 100),
      new Uint8Array(0),
    );
    expectExactUint8Array(
      await readFilePrefix(nonEmptyPath, 0),
      new Uint8Array(0),
    );
  });

  it('rejects invalid maxBytes values', async () => {
    await using dir = await createTmpDir();
    const filePath = path.join(dir.path, 'file.bin');
    await expect(readFilePrefix(filePath, -1)).rejects.toThrow(RangeError);
    await expect(readFilePrefix(filePath, Number.NaN)).rejects.toThrow(
      RangeError,
    );
    await expect(readFilePrefix(filePath, 1.5)).rejects.toThrow(RangeError);
  });

  it('handles partial reads and early EOF with exact-sized output', async () => {
    const fileBytes = new Uint8Array(Buffer.from('abcd'));
    let closeCount = 0;
    const fakeHandle = {
      stat: vi.fn(async () => ({size: 10})),
      read: vi.fn(
        async (
          target: Uint8Array,
          offset: number,
          length: number,
          position: number,
        ) => {
          if (position >= fileBytes.length) {
            return {bytesRead: 0, buffer: target};
          }
          const chunkLen = Math.min(2, length, fileBytes.length - position);
          target.set(fileBytes.subarray(position, position + chunkLen), offset);
          return {bytesRead: chunkLen, buffer: target};
        },
      ),
      close: vi.fn(async () => {
        closeCount += 1;
      }),
    };
    using _open = vi
      .spyOn(fs, 'open')
      .mockResolvedValue(fakeHandle as unknown as fs.FileHandle);

    const result = await readFilePrefix('truncated.bin', 10);
    expectExactUint8Array(result, fileBytes);
    expect(closeCount).toBe(1);
  });

  it('closes the handle when stat or read fails and propagates errors', async () => {
    await using dir = await createTmpDir();
    await expect(
      readFilePrefix(path.join(dir.path, 'missing.bin'), 16),
    ).rejects.toMatchObject({code: 'ENOENT'});

    const statFailClose = vi.fn(async () => {});
    const statFailHandle = {
      stat: vi.fn(async () => {
        throw new Error('Stat failed');
      }),
      read: vi.fn(),
      close: statFailClose,
    };
    using openSpy = vi
      .spyOn(fs, 'open')
      .mockResolvedValueOnce(statFailHandle as unknown as fs.FileHandle);

    await expect(readFilePrefix('stat-broken.bin', 16)).rejects.toThrow(
      'Stat failed',
    );
    expect(statFailClose).toHaveBeenCalledTimes(1);

    const readFailClose = vi.fn(async () => {});
    const readFailHandle = {
      stat: vi.fn(async () => ({size: 10})),
      read: vi.fn(async () => {
        throw new Error('Read failed');
      }),
      close: readFailClose,
    };
    openSpy.mockResolvedValueOnce(readFailHandle as unknown as fs.FileHandle);

    await expect(readFilePrefix('read-broken.bin', 16)).rejects.toThrow(
      'Read failed',
    );
    expect(readFailClose).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrently open file handles', async () => {
    const concurrency = getFileOperationConcurrency();
    const totalCalls = Math.max(concurrency * 3, 10);
    let openHandles = 0;
    let maxOpenHandles = 0;
    using _open = vi.spyOn(fs, 'open').mockImplementation(async () => {
      openHandles += 1;
      maxOpenHandles = Math.max(maxOpenHandles, openHandles);
      return {
        stat: async () => ({size: 4}),
        read: async (target: Uint8Array, offset: number) => {
          await new Promise((resolve) => {
            setTimeout(resolve, 1);
          });
          target.set(Buffer.from('data'), offset);
          return {bytesRead: 4, buffer: target};
        },
        close: async () => {
          await new Promise((resolve) => {
            setTimeout(resolve, 1);
          });
          openHandles -= 1;
        },
      } as unknown as fs.FileHandle;
    });

    const results = await Promise.all(
      Array.from({length: totalCalls}, (_, i) =>
        readFilePrefix(`file-${i}.bin`, 4),
      ),
    );
    expect(results).toHaveLength(totalCalls);
    expect(maxOpenHandles).toBe(concurrency);
    expect(openHandles).toBe(0);
  });

  it('shares the file operation queue with fs.readFile', async () => {
    const concurrency = getFileOperationConcurrency();
    let releaseReads!: () => void;
    const readsReleased = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    using _readFile = vi.spyOn(fs, 'readFile').mockImplementation(async () => {
      await readsReleased;
      return Buffer.from('full');
    });
    const fakeHandle = {
      stat: async () => ({size: 6}),
      read: async (target: Uint8Array, offset: number) => {
        target.set(Buffer.from('prefix'), offset);
        return {bytesRead: 6, buffer: target};
      },
      close: async () => {},
    } as unknown as fs.FileHandle;
    using openSpy = vi.spyOn(fs, 'open').mockResolvedValue(fakeHandle);

    const pendingReads = Array.from({length: concurrency}, (_, i) =>
      queuedFs.readFile(`file-${i}.txt`),
    );
    const prefixPromise = readFilePrefix('image.png', 6);

    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(openSpy).not.toHaveBeenCalled();

    releaseReads();
    await Promise.all(pendingReads);
    await expect(prefixPromise).resolves.toEqual(
      new Uint8Array(Buffer.from('prefix')),
    );
    expect(openSpy).toHaveBeenCalledTimes(1);
  });
});
