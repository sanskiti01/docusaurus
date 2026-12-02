/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {remark} from 'remark';
import mdx from 'remark-mdx';
import {read} from 'to-vfile';
import plugin, {type PluginOptions} from '../index';

const siteDir = path.join(__dirname, '__fixtures__');

const staticDirs = [
  path.join(__dirname, '__fixtures__/static'),
  path.join(__dirname, '__fixtures__/static2'),
];

const getProcessor = (options?: Partial<PluginOptions>) => {
  return remark()
    .use(mdx)
    .use(plugin, {
      siteDir,
      staticDirs,
      onBrokenMarkdownImages: 'throw',
      ...options,
    });
};

const processFixture = async (
  name: string,
  options?: Partial<PluginOptions>,
) => {
  const filePath = path.join(__dirname, `__fixtures__/${name}.md`);
  const file = await read(filePath);
  const processor = getProcessor(options);
  const result = await processor.process(file);
  return result.value;
};

const processContent = async (
  content: string,
  options?: Partial<PluginOptions>,
) => {
  const processor = getProcessor(options);
  const result = await processor.process({
    value: content,
    path: path.posix.join(siteDir, 'docs', 'myFile.mdx'),
  });
  return result.value.toString();
};

describe('transformImage plugin', () => {
  it('transform md images to <img />', async () => {
    // TODO split that large fixture into many smaller test cases?
    const result = await processFixture('img');
    expect(result).toMatchSnapshot();
  });

  it('pathname protocol', async () => {
    const result = await processContent(
      `![img](pathname:///img/unchecked.png)`,
    );
    expect(result).toMatchSnapshot();
  });

  it('does not HTML-escape alt and title', async () => {
    const result = await processContent(
      `![It's a "quoted" & alt](/img.png "It's a 'quoted' & title")`,
    );
    // &#x22; is how remark-mdx serializes " in a double-quoted attribute
    expect(result).toMatchInlineSnapshot(`
      "<img alt="It's a &#x22;quoted&#x22; & alt" src={require("!./../static/img.png?docusaurus-asset=image")} title="It's a 'quoted' & title" width="200" height="200" />
      "
    `);
  });

  it('does not choke on invalid image', async () => {
    using warn = vi.spyOn(console, 'warn');
    const result = await processContent(`![invalid image](/invalid.png)`);
    expect(result).toMatchSnapshot();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe('concurrent image processing', () => {
    function getExpectedConcurrencyLimit(): number {
      const envValue = process.env.DOCUSAURUS_FS_CONCURRENCY;
      const parsed = envValue ? Number.parseInt(envValue, 10) : NaN;
      return parsed > 0 ? parsed : 100;
    }

    async function createTmpDir() {
      return fs.mkdtempDisposable(
        path.join(await fs.realpath(tmpdir()), 'docusaurus-transformImage-'),
      );
    }

    // Minimal valid 320x240 extended WebP (VP8X) header (30 bytes)
    function createWebpHeader(width: number, height: number): Buffer {
      const buffer = Buffer.alloc(30);
      buffer.write('RIFF', 0, 'ascii');
      buffer.writeUInt32LE(22, 4);
      buffer.write('WEBP', 8, 'ascii');
      buffer.write('VP8X', 12, 'ascii');
      buffer.writeUInt32LE(10, 16);
      const w = width - 1;
      const h = height - 1;
      buffer[24] = w & 0xff;
      buffer[25] = (w >> 8) & 0xff;
      buffer[26] = (w >> 16) & 0xff;
      buffer[27] = h & 0xff;
      buffer[28] = (h >> 8) & 0xff;
      buffer[29] = (h >> 16) & 0xff;
      return buffer;
    }

    function trackOpenHandles() {
      const origOpen = fs.open.bind(fs);
      let openHandles = 0;
      let maxOpenHandles = 0;
      let totalOpens = 0;

      const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await origOpen(...args);
        totalOpens += 1;
        openHandles += 1;
        maxOpenHandles = Math.max(maxOpenHandles, openHandles);

        const origRead = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation((async (
          ...readArgs: Parameters<typeof handle.read>
        ) => {
          await new Promise((resolve) => {
            setTimeout(resolve, 1);
          });
          return origRead(...readArgs);
        }) as typeof handle.read);

        const origClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          try {
            await origClose();
          } finally {
            openHandles -= 1;
          }
        });

        return handle;
      });

      return {
        spy,
        getStats: () => ({openHandles, maxOpenHandles, totalOpens}),
      };
    }

    it('detects dimensions for valid WebP, SVG, and >512 KiB PNG images', async () => {
      await using dir = await createTmpDir();
      const pngBytes = await fs.readFile(
        path.join(siteDir, 'static', 'img.png'),
      );
      await fs.writeFile(
        path.join(dir.path, 'valid.webp'),
        createWebpHeader(320, 240),
      );
      await fs.writeFile(
        path.join(dir.path, 'valid.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>',
      );
      await fs.writeFile(
        path.join(dir.path, 'large.png'),
        Buffer.concat([pngBytes, Buffer.alloc(600 * 1024)]),
      );

      const processor = getProcessor({
        siteDir: dir.path,
        staticDirs: [dir.path],
      });
      const result = await processor.process({
        value:
          '![webp](/valid.webp)\n\n![svg](/valid.svg)\n\n![large](/large.png)',
        path: path.join(dir.path, 'docs', 'doc.mdx'),
      });
      const output = result.value.toString();
      expect(output).toContain('width="320" height="240"');
      expect(output).toContain('width="120" height="80"');
      expect(output).toContain('width="200" height="200"');
    });

    it('warns without fabricating dimensions for truncated image headers', async () => {
      // cSpell:ignore IHDR EXIF
      await using dir = await createTmpDir();
      const validPngBytes = await fs.readFile(
        path.join(siteDir, 'static', 'img.png'),
      );
      // 16-byte PNG header truncated before width/height (IHDR bytes 16..23)
      const truncatedPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        0x49, 0x48, 0x44, 0x52,
      ]);
      const truncatedGif = Buffer.from('GIF89a');
      // 24-byte WebP VP8X header truncated before width/height (bytes 24..29)
      const truncatedWebp = Buffer.concat([
        Buffer.from('RIFF\x20\x00\x00\x00WEBP', 'latin1'),
        Buffer.from('VP8X\x0a\x00\x00\x00\x00\x00\x00\x00', 'latin1'),
      ]);
      // JPEG with truncated APP1 EXIF block followed by SOF0
      const truncatedExifJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
        0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0xff, 0xc0, 0x00, 0x0b,
        0x08, 0x00, 0x64, 0x00, 0xc8,
      ]);

      await Promise.all([
        fs.writeFile(path.join(dir.path, 'valid.png'), validPngBytes),
        fs.writeFile(path.join(dir.path, 'truncated.png'), truncatedPng),
        fs.writeFile(path.join(dir.path, 'truncated.gif'), truncatedGif),
        fs.writeFile(path.join(dir.path, 'truncated.webp'), truncatedWebp),
        fs.writeFile(
          path.join(dir.path, 'truncated-exif.jpg'),
          truncatedExifJpeg,
        ),
      ]);

      using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      using error = vi.spyOn(console, 'error').mockImplementation(() => {});

      const processor = getProcessor({
        siteDir: dir.path,
        staticDirs: [dir.path],
      });
      const result = await processor.process({
        value: [
          '![valid](./valid.png)',
          '![truncated-png](./truncated.png)',
          '![truncated-gif](./truncated.gif)',
          '![truncated-webp](./truncated.webp)',
          '![truncated-jpg](./truncated-exif.jpg)',
        ].join('\n\n'),
        path: path.join(dir.path, 'doc.mdx'),
      });
      const output = result.value.toString();

      expect(output).toContain(
        '<img alt="valid" src={require("!./valid.png?docusaurus-asset=image")} width="200" height="200" />',
      );
      expect(output).toContain(
        '<img alt="truncated-png" src={require("!./truncated.png?docusaurus-asset=image")} />',
      );
      expect(output).toContain(
        '<img alt="truncated-gif" src={require("!./truncated.gif?docusaurus-asset=image")} />',
      );
      expect(output).toContain(
        '<img alt="truncated-webp" src={require("!./truncated.webp?docusaurus-asset=image")} />',
      );
      expect(output).toContain(
        '<img alt="truncated-jpg" src={require("!./truncated-exif.jpg?docusaurus-asset=image")} />',
      );
      expect(warn).toHaveBeenCalledTimes(4);
      expect(error).toHaveBeenCalledTimes(4);
    });

    it('bounds open file handles for a large batch of valid and invalid images', async () => {
      await using dir = await createTmpDir();
      const pngBytes = await fs.readFile(
        path.join(siteDir, 'static', 'img.png'),
      );
      const webpBytes = createWebpHeader(320, 240);

      const concurrencyLimit = getExpectedConcurrencyLimit();
      const imageCount = Math.max(250, concurrencyLimit * 2 + 50);
      await Promise.all([
        ...Array.from({length: imageCount}, (_, i) =>
          i % 2 === 0
            ? fs.writeFile(path.join(dir.path, `img-${i}.png`), pngBytes)
            : fs.writeFile(path.join(dir.path, `img-${i}.webp`), webpBytes),
        ),
        fs.writeFile(path.join(dir.path, 'empty.png'), ''),
        fs.writeFile(path.join(dir.path, 'corrupt.webp'), 'not an image'),
      ]);

      const markdown = [
        ...Array.from({length: imageCount}, (_, i) =>
          i % 2 === 0
            ? `![img-${i}](./img-${i}.png)`
            : `![img-${i}](./img-${i}.webp)`,
        ),
        '![empty](./empty.png)',
        '![corrupt](./corrupt.webp)',
      ].join('\n\n');

      const tracker = trackOpenHandles();
      using _openSpy = tracker.spy;
      using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      using error = vi.spyOn(console, 'error').mockImplementation(() => {});

      const processor = getProcessor({
        siteDir: dir.path,
        staticDirs: [dir.path],
      });
      const result = await processor.process({
        value: markdown,
        path: path.join(dir.path, 'doc.mdx'),
      });
      const output = result.value.toString();

      for (let i = 0; i < imageCount; i += 1) {
        const expectedTag =
          i % 2 === 0
            ? `<img alt="img-${i}" src={require("!./img-${i}.png?docusaurus-asset=image")} width="200" height="200" />`
            : `<img alt="img-${i}" src={require("!./img-${i}.webp?docusaurus-asset=image")} width="320" height="240" />`;
        expect(output).toContain(expectedTag);
      }
      expect(output).toContain(
        '<img alt="empty" src={require("!./empty.png?docusaurus-asset=image")} />',
      );
      expect(output).toContain(
        '<img alt="corrupt" src={require("!./corrupt.webp?docusaurus-asset=image")} />',
      );

      expect(warn).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(2);
      const stats = tracker.getStats();
      expect(stats.totalOpens).toBe(imageCount + 2);
      expect(stats.maxOpenHandles).toBeGreaterThanOrEqual(
        Math.min(concurrencyLimit, 2),
      );
      expect(stats.maxOpenHandles).toBeLessThanOrEqual(concurrencyLimit);
      expect(stats.openHandles).toBe(0);
    });

    it('bounds open file handles across multiple documents processed concurrently', async () => {
      await using dir = await createTmpDir();
      const pngBytes = await fs.readFile(
        path.join(siteDir, 'static', 'img.png'),
      );

      const concurrencyLimit = getExpectedConcurrencyLimit();
      const imagesPerDoc = 5;
      const docCount = Math.max(50, Math.ceil((concurrencyLimit * 2 + 50) / 5));
      const totalImages = docCount * imagesPerDoc;
      await Promise.all(
        Array.from({length: totalImages}, (_, i) =>
          fs.writeFile(path.join(dir.path, `img-${i}.png`), pngBytes),
        ),
      );

      const tracker = trackOpenHandles();
      using _openSpy = tracker.spy;
      using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const processor = getProcessor({
        siteDir: dir.path,
        staticDirs: [dir.path],
      });
      const outputs = await Promise.all(
        Array.from({length: docCount}, (_, docIndex) => {
          const docContent = Array.from(
            {length: imagesPerDoc},
            (__, offset) => {
              const id = docIndex * imagesPerDoc + offset;
              return `![img-${id}](./img-${id}.png)`;
            },
          ).join('\n\n');
          return processor
            .process({
              value: docContent,
              path: path.join(dir.path, `doc-${docIndex}.mdx`),
            })
            .then((res) => res.value.toString());
        }),
      );

      outputs.forEach((output, docIndex) => {
        for (let offset = 0; offset < imagesPerDoc; offset += 1) {
          const id = docIndex * imagesPerDoc + offset;
          expect(output).toContain(
            `<img alt="img-${id}" src={require("!./img-${id}.png?docusaurus-asset=image")} width="200" height="200" />`,
          );
        }
      });

      expect(warn).not.toHaveBeenCalled();
      const stats = tracker.getStats();
      expect(stats.totalOpens).toBe(totalImages);
      expect(stats.maxOpenHandles).toBeGreaterThanOrEqual(
        Math.min(concurrencyLimit, 2),
      );
      expect(stats.maxOpenHandles).toBeLessThanOrEqual(concurrencyLimit);
      expect(stats.openHandles).toBe(0);
    });
  });

  describe('onBrokenMarkdownImages', () => {
    const fixtures = {
      doesNotExistAbsolute: `![img](/img/doesNotExist.png)`,
      doesNotExistRelative: `![img](./doesNotExist.png)`,
      doesNotExistSiteAlias: `![img](@site/doesNotExist.png)`,
      urlEmpty: `![img]()`,
    };

    describe('throws', () => {
      it('if image absolute path does not exist', async () => {
        await expect(processContent(fixtures.doesNotExistAbsolute)).rejects
          .toThrowErrorMatchingInlineSnapshot(`
          [Error: Markdown image with URL \`/img/doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.
          To ignore this error, use the \`siteConfig.markdown.hooks.onBrokenMarkdownImages\` option, or apply the \`pathname://\` protocol to the broken image URLs.]
        `);
      });

      it('if image relative path does not exist', async () => {
        await expect(processContent(fixtures.doesNotExistRelative)).rejects
          .toThrowErrorMatchingInlineSnapshot(`
          [Error: Markdown image with URL \`./doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.
          To ignore this error, use the \`siteConfig.markdown.hooks.onBrokenMarkdownImages\` option, or apply the \`pathname://\` protocol to the broken image URLs.]
        `);
      });

      it('if image @site path does not exist', async () => {
        await expect(processContent(fixtures.doesNotExistSiteAlias)).rejects
          .toThrowErrorMatchingInlineSnapshot(`
          [Error: Markdown image with URL \`@site/doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.
          To ignore this error, use the \`siteConfig.markdown.hooks.onBrokenMarkdownImages\` option, or apply the \`pathname://\` protocol to the broken image URLs.]
        `);
      });

      it('if image url empty', async () => {
        await expect(processContent(fixtures.urlEmpty)).rejects
          .toThrowErrorMatchingInlineSnapshot(`
          [Error: Markdown image with empty URL found in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1).
          To ignore this error, use the \`siteConfig.markdown.hooks.onBrokenMarkdownImages\` option, or apply the \`pathname://\` protocol to the broken image URLs.]
        `);
      });
    });

    describe('warns', () => {
      function processWarn(content: string) {
        return processContent(content, {onBrokenMarkdownImages: 'warn'});
      }

      it('if image absolute path does not exist', async () => {
        using warn = vi.spyOn(console, 'warn');
        const result = await processWarn(fixtures.doesNotExistAbsolute);
        expect(result).toMatchInlineSnapshot(`
          "![img](/img/doesNotExist.png)
          "
        `);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "[WARNING] Markdown image with URL \`/img/doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.",
            ],
          ]
        `);
      });

      it('if image relative path does not exist', async () => {
        using warn = vi.spyOn(console, 'warn');
        const result = await processWarn(fixtures.doesNotExistRelative);
        expect(result).toMatchInlineSnapshot(`
          "![img](./doesNotExist.png)
          "
        `);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "[WARNING] Markdown image with URL \`./doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.",
            ],
          ]
        `);
      });

      it('if image @site path does not exist', async () => {
        using warn = vi.spyOn(console, 'warn');
        const result = await processWarn(fixtures.doesNotExistSiteAlias);
        expect(result).toMatchInlineSnapshot(`
          "![img](@site/doesNotExist.png)
          "
        `);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "[WARNING] Markdown image with URL \`@site/doesNotExist.png\` in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1) couldn't be resolved to an existing local image file.",
            ],
          ]
        `);
      });

      it('if image url empty', async () => {
        using warn = vi.spyOn(console, 'warn');
        const result = await processWarn(fixtures.urlEmpty);
        expect(result).toMatchInlineSnapshot(`
          "![img]()
          "
        `);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "[WARNING] Markdown image with empty URL found in source file "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx" (1:1).",
            ],
          ]
        `);
      });
    });

    describe('function form', () => {
      function processWarn(content: string) {
        return processContent(content, {
          onBrokenMarkdownImages: (params) => {
            console.log('onBrokenMarkdownImages called for ', params);
            // We can alter the AST Node
            params.node.alt = 'new 404 alt';
            params.node.url = 'ignored, less important than returned value';
            // Or return a new URL
            return '/404.png';
          },
        });
      }

      it('if image absolute path does not exist', async () => {
        using log = vi.spyOn(console, 'log');

        const result = await processWarn(fixtures.doesNotExistAbsolute);
        expect(result).toMatchInlineSnapshot(`
          "![new 404 alt](/404.png)
          "
        `);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "onBrokenMarkdownImages called for ",
              {
                "node": {
                  "alt": "new 404 alt",
                  "position": {
                    "end": {
                      "column": 30,
                      "line": 1,
                      "offset": 29,
                    },
                    "start": {
                      "column": 1,
                      "line": 1,
                      "offset": 0,
                    },
                  },
                  "title": null,
                  "type": "image",
                  "url": "/404.png",
                },
                "sourceFilePath": "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx",
                "url": "/img/doesNotExist.png",
              },
            ],
          ]
        `);
      });

      it('if image relative path does not exist', async () => {
        using log = vi.spyOn(console, 'log');

        const result = await processWarn(fixtures.doesNotExistRelative);
        expect(result).toMatchInlineSnapshot(`
          "![new 404 alt](/404.png)
          "
        `);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "onBrokenMarkdownImages called for ",
              {
                "node": {
                  "alt": "new 404 alt",
                  "position": {
                    "end": {
                      "column": 27,
                      "line": 1,
                      "offset": 26,
                    },
                    "start": {
                      "column": 1,
                      "line": 1,
                      "offset": 0,
                    },
                  },
                  "title": null,
                  "type": "image",
                  "url": "/404.png",
                },
                "sourceFilePath": "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx",
                "url": "./doesNotExist.png",
              },
            ],
          ]
        `);
      });

      it('if image @site path does not exist', async () => {
        using log = vi.spyOn(console, 'log');

        const result = await processWarn(fixtures.doesNotExistSiteAlias);
        expect(result).toMatchInlineSnapshot(`
          "![new 404 alt](/404.png)
          "
        `);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "onBrokenMarkdownImages called for ",
              {
                "node": {
                  "alt": "new 404 alt",
                  "position": {
                    "end": {
                      "column": 31,
                      "line": 1,
                      "offset": 30,
                    },
                    "start": {
                      "column": 1,
                      "line": 1,
                      "offset": 0,
                    },
                  },
                  "title": null,
                  "type": "image",
                  "url": "/404.png",
                },
                "sourceFilePath": "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx",
                "url": "@site/doesNotExist.png",
              },
            ],
          ]
        `);
      });

      it('if image url empty', async () => {
        using log = vi.spyOn(console, 'log');

        const result = await processWarn(fixtures.urlEmpty);
        expect(result).toMatchInlineSnapshot(`
          "![new 404 alt](/404.png)
          "
        `);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls).toMatchInlineSnapshot(`
          [
            [
              "onBrokenMarkdownImages called for ",
              {
                "node": {
                  "alt": "new 404 alt",
                  "position": {
                    "end": {
                      "column": 9,
                      "line": 1,
                      "offset": 8,
                    },
                    "start": {
                      "column": 1,
                      "line": 1,
                      "offset": 0,
                    },
                  },
                  "title": null,
                  "type": "image",
                  "url": "/404.png",
                },
                "sourceFilePath": "packages/docusaurus-mdx-loader/src/remark/transformImage/__tests__/__fixtures__/docs/myFile.mdx",
                "url": "",
              },
            ],
          ]
        `);
      });
    });
  });
});
