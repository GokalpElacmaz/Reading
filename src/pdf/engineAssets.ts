import { Asset } from 'expo-asset';
import { Directory, File, Paths } from 'expo-file-system';

import { LAYOUT_VERSION } from './types';

/**
 * pdf.js and the extraction engine ship as bundled `.txt` assets. WKWebView will
 * not load them straight out of the bundle, so on first launch we copy them into
 * a directory we own and point the engine WebView at an HTML file there.
 */

const ENGINE_BUILD = 34; // bump to force a rewrite after editing engine.txt

/**
 * The engine stamps every layout it writes with the format version. It is a
 * standalone script asset and cannot import, so the number is substituted here
 * rather than kept in step by hand — which is how it came to disagree with the
 * reader in the first place.
 */
function stampVersion(engine: string): string {
  const next = engine.replace(/var VERSION = \d+;/, `var VERSION = ${LAYOUT_VERSION};`);
  if (next === engine) throw new Error('engine.txt has no VERSION declaration to stamp');
  return next;
}

export type EngineFiles = { htmlUri: string; dirUri: string };

let cached: Promise<EngineFiles> | null = null;

const HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>engine</title>
</head>
<body>
<script src="./pdf.worker.js"></script>
<script src="./pdf.lib.js"></script>
<script src="./engine.js"></script>
</body>
</html>
`;

async function assetText(mod: number): Promise<string> {
  const [asset] = await Asset.loadAsync(mod);
  const uri = asset.localUri ?? asset.uri;
  if (!uri) throw new Error('engine asset has no local uri');
  return await new File(uri).text();
}

function put(dir: Directory, name: string, contents: string) {
  const file = new File(dir, name);
  if (file.exists) file.delete();
  file.create();
  file.write(contents);
}

export function installEngine(): Promise<EngineFiles> {
  if (cached) return cached;
  cached = (async () => {
    const dir = new Directory(Paths.document, 'engine');
    if (!dir.exists) dir.create({ intermediates: true });

    const stamp = new File(dir, 'build.txt');
    const html = new File(dir, 'index.html');
    const fresh = stamp.exists && html.exists && stamp.textSync() === String(ENGINE_BUILD);

    if (!fresh) {
      const [lib, worker, engine] = await Promise.all([
        assetText(require('../../assets/pdfjs/pdf.lib.txt')),
        assetText(require('../../assets/pdfjs/pdf.worker.txt')),
        assetText(require('../../assets/pdfjs/engine.txt')),
      ]);
      put(dir, 'pdf.lib.js', lib);
      put(dir, 'pdf.worker.js', worker);
      put(dir, 'engine.js', stampVersion(engine));
      put(dir, 'index.html', HTML);
      put(dir, 'build.txt', String(ENGINE_BUILD));
    }

    return { htmlUri: new File(dir, 'index.html').uri, dirUri: dir.uri };
  })().catch((e) => {
    cached = null;
    throw e;
  });
  return cached;
}
