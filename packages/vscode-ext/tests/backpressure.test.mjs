import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from '../../../node_modules/esbuild/lib/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..');

async function loadModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(extRoot, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    external: ['vscode'],
    write: false,
  });
  const code = result.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(url);
}

test('encodeBase64 / decodeBase64 round-trip in Node and browser fallback', async () => {
  const { encodeBase64, decodeBase64, RING_BUFFER_CAPACITY } = await loadModule('src/backpressure.ts');

  // Empty
  assert.equal(encodeBase64(new Uint8Array(0)), '');
  assert.equal(decodeBase64('').byteLength, 0);

  // Full 256KB payload
  const payload = new Uint8Array(RING_BUFFER_CAPACITY);
  for (let i = 0; i < payload.length; i++) {
    payload[i] = i & 0xff;
  }
  const b64 = encodeBase64(payload);
  // Compact Base64 overhead (~1.33x)
  assert.ok(b64.length < payload.length * 1.35);
  assert.deepEqual(decodeBase64(b64), payload);

  // Simulate Browser Worker environment (no global Buffer)
  const savedBuffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    const browserB64 = encodeBase64(payload);
    assert.equal(browserB64, b64);
    assert.deepEqual(decodeBase64(browserB64), payload);
  } finally {
    globalThis.Buffer = savedBuffer;
  }
});

test('FixedByteRingBuffer keeps O(1) capacity, wraps correctly, and tracks dropped bytes', async () => {
  const { FixedByteRingBuffer } = await loadModule('src/backpressure.ts');
  const ring = new FixedByteRingBuffer(8);

  ring.write(new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(ring.length, 5);
  assert.equal(ring.totalDroppedBytes, 0);

  // Overflow by 2 bytes -> drops oldest [1, 2]
  ring.write(new Uint8Array([6, 7, 8, 9, 10]));
  assert.equal(ring.length, 8);
  assert.equal(ring.totalDroppedBytes, 2);
  assert.deepEqual(ring.drain(), new Uint8Array([3, 4, 5, 6, 7, 8, 9, 10]));
  assert.equal(ring.length, 0);

  // Single oversized chunk (> capacity) keeps trailing 8 bytes
  ring.write(new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]));
  assert.equal(ring.length, 8);
  assert.equal(ring.totalDroppedBytes, 5);
  assert.deepEqual(ring.drain(), new Uint8Array([13, 14, 15, 16, 17, 18, 19, 20]));
});

test('StreamCoalescer enforces 3-frame sliding window backpressure and coalesces bursts', async () => {
  const { StreamCoalescer, MAX_IN_FLIGHT_BATCHES } = await loadModule('src/backpressure.ts');
  assert.equal(MAX_IN_FLIGHT_BATCHES, 3);

  const emitted = [];
  const coalescer = new StreamCoalescer({
    flushIntervalMs: 16,
    maxInFlightBatches: 3,
    ringBufferCapacity: 8,
    onEmit: (batch) => emitted.push(batch),
  });

  // Burst 1, 2, 3 fill the sliding window
  coalescer.enqueue(new Uint8Array([1, 2]), 10);
  assert.equal(coalescer.flushNow(), true);
  coalescer.enqueue(new Uint8Array([3, 4]), 20);
  assert.equal(coalescer.flushNow(), true);
  coalescer.enqueue(new Uint8Array([5, 6]), 30);
  assert.equal(coalescer.flushNow(), true);
  assert.equal(emitted.length, 3);
  assert.equal(coalescer.getStats().inFlightBatches, 3);

  // While window is full, enqueueing > capacity stays bounded and drops oldest bytes
  coalescer.enqueue(new Uint8Array([10, 11, 12, 13, 14]), 40);
  coalescer.enqueue(new Uint8Array([15, 16, 17, 18, 19]), 50);
  assert.equal(coalescer.flushNow(), false);
  assert.equal(emitted.length, 3);
  assert.equal(coalescer.getStats().droppedRawBytes, 2);

  // ACK frame 1 immediately flushes the coalesced trailing 8 bytes
  coalescer.ack(emitted[0].seq);
  assert.equal(emitted.length, 4);
  assert.deepEqual(emitted[3].bytes, new Uint8Array([12, 13, 14, 15, 16, 17, 18, 19]));
  assert.equal(coalescer.getStats().inFlightBatches, 3);
  assert.equal(coalescer.getStats().totalIngestedBytes, 16);

  coalescer.dispose();
});

test('StreamCoalescer preserves buffered bytes when canEmit returns false', async () => {
  const { StreamCoalescer } = await loadModule('src/backpressure.ts');
  let ready = false;
  const emitted = [];
  const coalescer = new StreamCoalescer({
    flushIntervalMs: 10,
    canEmit: () => ready,
    onEmit: (batch) => emitted.push(batch),
  });

  coalescer.enqueue(new Uint8Array([7, 8, 9]), 100);
  assert.equal(coalescer.flushNow(), false);
  assert.equal(emitted.length, 0);

  ready = true;
  assert.equal(coalescer.flushNow(), true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0].bytes, new Uint8Array([7, 8, 9]));
  coalescer.dispose();
});

test('buildWebviewCsp returns strict CSP without unsafe-eval', async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(extRoot, 'src/webview-host.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [
      {
        name: 'vscode-stub',
        setup(build) {
          build.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `
              export const ViewColumn = { Active: -1, Beside: -2 };
              export const ColorThemeKind = { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 };
              export const UIKind = { Desktop: 1, Web: 2 };
              export const env = { uiKind: 1 };
              export const Uri = { joinPath: (...p) => ({ toString: () => p.join('/') }), file: (p) => ({ path: p, toString: () => p }) };
              export const window = { activeColorTheme: { kind: 2 }, onDidChangeActiveColorTheme: () => ({ dispose() {} }) };
              export const workspace = { fs: { readFile: async () => new Uint8Array(0), writeFile: async () => {} } };
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const code = result.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  const { buildWebviewCsp } = await import(url);

  const csp = buildWebviewCsp('https://example.vscode-cdn.net');
  assert.equal(
    csp,
    "default-src 'none'; script-src https://example.vscode-cdn.net 'wasm-unsafe-eval'; style-src https://example.vscode-cdn.net 'unsafe-inline'; img-src https://example.vscode-cdn.net data: blob:; worker-src https://example.vscode-cdn.net blob:; connect-src https://example.vscode-cdn.net ws://127.0.0.1:* http://127.0.0.1:*"
  );
  assert.ok(!csp.includes("'unsafe-eval'"));
  assert.ok(csp.includes("'wasm-unsafe-eval'"));

  const fs = await import('node:fs/promises');
  const hostSrc = await fs.readFile(path.join(extRoot, 'src/webview-host.ts'), 'utf8');
  assert.ok(hostSrc.includes('retainContextWhenHidden: true'));
});
