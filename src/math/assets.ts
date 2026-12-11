import { Asset } from 'expo-asset';
import { Directory, File, Paths } from 'expo-file-system';

import { fnv1a } from '../util/hash';

const KATEX_JS: number = require('../../assets/katex/katex.min.txt');
const KATEX_CSS: number = require('../../assets/katex/katex.min.css.txt');

const FONT_ASSETS: [string, number][] = [
  ['KaTeX_AMS-Regular.woff2', require('../../assets/katex/fonts/KaTeX_AMS-Regular.woff2.txt')],
  ['KaTeX_Caligraphic-Bold.woff2', require('../../assets/katex/fonts/KaTeX_Caligraphic-Bold.woff2.txt')],
  ['KaTeX_Caligraphic-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Caligraphic-Regular.woff2.txt')],
  ['KaTeX_Fraktur-Bold.woff2', require('../../assets/katex/fonts/KaTeX_Fraktur-Bold.woff2.txt')],
  ['KaTeX_Fraktur-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Fraktur-Regular.woff2.txt')],
  ['KaTeX_Main-Bold.woff2', require('../../assets/katex/fonts/KaTeX_Main-Bold.woff2.txt')],
  ['KaTeX_Main-BoldItalic.woff2', require('../../assets/katex/fonts/KaTeX_Main-BoldItalic.woff2.txt')],
  ['KaTeX_Main-Italic.woff2', require('../../assets/katex/fonts/KaTeX_Main-Italic.woff2.txt')],
  ['KaTeX_Main-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Main-Regular.woff2.txt')],
  ['KaTeX_Math-BoldItalic.woff2', require('../../assets/katex/fonts/KaTeX_Math-BoldItalic.woff2.txt')],
  ['KaTeX_Math-Italic.woff2', require('../../assets/katex/fonts/KaTeX_Math-Italic.woff2.txt')],
  ['KaTeX_SansSerif-Bold.woff2', require('../../assets/katex/fonts/KaTeX_SansSerif-Bold.woff2.txt')],
  ['KaTeX_SansSerif-Italic.woff2', require('../../assets/katex/fonts/KaTeX_SansSerif-Italic.woff2.txt')],
  ['KaTeX_SansSerif-Regular.woff2', require('../../assets/katex/fonts/KaTeX_SansSerif-Regular.woff2.txt')],
  ['KaTeX_Script-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Script-Regular.woff2.txt')],
  ['KaTeX_Size1-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Size1-Regular.woff2.txt')],
  ['KaTeX_Size2-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Size2-Regular.woff2.txt')],
  ['KaTeX_Size3-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Size3-Regular.woff2.txt')],
  ['KaTeX_Size4-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Size4-Regular.woff2.txt')],
  ['KaTeX_Typewriter-Regular.woff2', require('../../assets/katex/fonts/KaTeX_Typewriter-Regular.woff2.txt')],
];

const HTML = `<!doctype html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<link rel="stylesheet" href="./katex.min.css">
<style>
html,body{margin:0;padding:0;min-width:100%;width:max-content;background:transparent;overflow:visible}
#math{box-sizing:border-box;display:inline-block;width:max-content;padding:16px 32px;white-space:nowrap;transform-origin:top left}
/* KaTeX centers display math by default. If the formula is wider than the
   WebView that gives it a negative left edge, which no native horizontal
   scroller can reach. Anchor it at the left and let the outer ScrollView do
   the navigation. */
.katex-display{margin:0;text-align:left}
#math.rich .katex{font-size:1.05em}
</style>
</head><body><div id="math"></div><script src="./katex.min.js"></script><script>
window.draw=async function(tex,color,size,width,macros){try{
 var el=document.getElementById('math');
 el.className='';
 el.style.transform='none';el.style.color=color;el.style.fontSize=size+'px';el.style.minWidth=width+'px';
 katex.render(tex,el,{displayMode:true,throwOnError:true,strict:'ignore',trust:false,output:'htmlAndMathml',macros:macros||{}});
 if(document.fonts&&document.fonts.ready)await document.fonts.ready;
 requestAnimationFrame(function(){requestAnimationFrame(function(){
  var box=el.getBoundingClientRect();
  var formula=el.querySelector('.katex');
  var formulaBox=formula?formula.getBoundingClientRect():box;
  var range=document.createRange();range.selectNodeContents(el);
  var rangeBox=range.getBoundingClientRect();
  var minLeft=Math.min(box.left,rangeBox.left),maxRight=Math.max(box.right,rangeBox.right);
  var minTop=Math.min(box.top,rangeBox.top),maxBottom=Math.max(box.bottom,rangeBox.bottom);
  var nodes=el.querySelectorAll('*');
  for(var i=0;i<nodes.length;i++){
   var r=nodes[i].getBoundingClientRect();
   if(r.width||r.height){minLeft=Math.min(minLeft,r.left);maxRight=Math.max(maxRight,r.right);minTop=Math.min(minTop,r.top);maxBottom=Math.max(maxBottom,r.bottom);}
  }
  var formulaWidth=Math.max(formula?formula.scrollWidth:0,formulaBox.width,maxRight-minLeft);
  var naturalWidth=Math.ceil(Math.max(document.documentElement.scrollWidth,document.body.scrollWidth,el.scrollWidth,formulaWidth)+16);
  var naturalHeight=Math.ceil(Math.max(box.height,el.scrollHeight,maxBottom-minTop));
  var height=Math.max(40,naturalHeight+4);
  window.ReactNativeWebView.postMessage(JSON.stringify({ok:true,height:height,width:naturalWidth}));
 });});
}catch(e){window.ReactNativeWebView.postMessage(JSON.stringify({ok:false}));}};
/* Macros matter as much here as they do for display maths. Without them every
   inline run written in the author's own shorthand (\boldell, \boldL) threw,
   and the catch below printed the raw LaTeX into the middle of the sentence. */
window.drawRich=async function(runs,color,size,width,lineHeight,fontFamily,macros){try{
 var el=document.getElementById('math');
 el.className='rich';
 el.innerHTML='';el.style.transform='none';el.style.display='block';el.style.boxSizing='border-box';
 el.style.width=width+'px';el.style.padding='0';el.style.whiteSpace='normal';el.style.color=color;
 el.style.fontSize=size+'px';el.style.lineHeight=lineHeight+'px';el.style.fontFamily=fontFamily;
 for(var i=0;i<runs.length;i++){
  var run=runs[i],span=document.createElement('span');
  if(run.t==='text')span.textContent=run.s;
  else if(!run.latex)span.textContent=run.source;
  else{span.style.whiteSpace='nowrap';try{katex.render(run.latex,span,{displayMode:false,throwOnError:true,strict:'ignore',trust:false,output:'htmlAndMathml',macros:macros||{}});}catch(e){span.textContent=run.source;}}
  el.appendChild(span);
 }
 if(document.fonts&&document.fonts.ready)await document.fonts.ready;
 requestAnimationFrame(function(){requestAnimationFrame(function(){
  var height=Math.max(lineHeight,Math.ceil(el.getBoundingClientRect().height)+4);
  window.ReactNativeWebView.postMessage(JSON.stringify({ok:true,height:height}));
 });});
}catch(e){window.ReactNativeWebView.postMessage(JSON.stringify({ok:false}));}};
</script></body></html>`;

let cached: Promise<string> | null = null;

/**
 * What the installed renderer was built from — the page above and each asset —
 * instead of a build number bumped by hand whenever the page changed.
 */
async function rendererStamp(): Promise<string> {
  const parts = [fnv1a(HTML)];
  for (const mod of [KATEX_JS, KATEX_CSS]) {
    parts.push(Asset.fromModule(mod).hash ?? fnv1a(await (await loadAsset(mod)).text()));
  }
  for (const [name, mod] of FONT_ASSETS) parts.push(Asset.fromModule(mod).hash ?? name);
  return parts.join(':');
}

async function loadAsset(module: number) {
  const [asset] = await Asset.loadAsync(module);
  if (!asset.localUri && !asset.uri) throw new Error('math asset unavailable');
  return new File(asset.localUri ?? asset.uri);
}

async function copyAsset(source: Promise<File>, destination: File) {
  if (destination.exists) destination.delete();
  await (await source).copy(destination);
}

export function installMathRenderer(): Promise<string> {
  if (cached) return cached;
  cached = (async () => {
    const dir = new Directory(Paths.document, 'math-renderer');
    if (!dir.exists) dir.create({ intermediates: true });
    const fonts = new Directory(dir, 'fonts');
    if (!fonts.exists) fonts.create({ intermediates: true });
    const expected = await rendererStamp();
    const stamp = new File(dir, 'build.txt');
    const html = new File(dir, 'index.html');
    if (!stamp.exists || !html.exists || stamp.textSync() !== expected) {
      const [js, css] = await Promise.all([loadAsset(KATEX_JS), loadAsset(KATEX_CSS)]);
      const copies: Promise<unknown>[] = [
        copyAsset(Promise.resolve(js), new File(dir, 'katex.min.js')),
        copyAsset(Promise.resolve(css), new File(dir, 'katex.min.css')),
      ];
      for (const [name, module] of FONT_ASSETS) copies.push(copyAsset(loadAsset(module), new File(fonts, name)));
      await Promise.all(copies);
      if (html.exists) html.delete();
      if (stamp.exists) stamp.delete();
      html.create(); html.write(HTML);
      stamp.create(); stamp.write(expected);
    }
    return html.uri;
  })().catch((error) => { cached = null; throw error; });
  return cached;
}
