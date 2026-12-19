import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from '../../../node_modules/esbuild/lib/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..');
const entry = path.join(extRoot, 'src', 'extension.ts');

const shared = {
  entryPoints: [entry],
  bundle: true,
  format: 'cjs',
  external: ['vscode'],
  sourcemap: true,
  minify: true,
  target: ['es2022'],
  logLevel: 'info',
};

async function main() {
  // Desktop Node extension bundle
  await esbuild.build({
    ...shared,
    platform: 'node',
    outfile: path.join(extRoot, 'dist', 'node', 'extension.js'),
    define: {
      'process.env.PLOTTER_TARGET': JSON.stringify('node'),
    },
  });

  // Web Browser Worker extension bundle (vscode.dev / remote web host)
  await esbuild.build({
    ...shared,
    platform: 'browser',
    conditions: ['worker', 'browser', 'import', 'default'],
    outfile: path.join(extRoot, 'dist', 'web', 'extension.js'),
    define: {
      'process.env.PLOTTER_TARGET': JSON.stringify('web'),
    },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
