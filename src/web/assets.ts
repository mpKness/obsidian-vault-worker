// The web UI's stylesheet and script, served from this Worker so pages load
// nothing from anywhere else.

export const CSS = `
:root {
  color-scheme: light dark;
  --bg: light-dark(#eaf0ee, #0d1514);
  --surface: light-dark(#ffffff, #15211f);
  --ink: light-dark(#14211e, #dde8e4);
  --muted: light-dark(#52635e, #93a8a1);
  --line: light-dark(#cbd7d3, #2a3b37);
  --pine: light-dark(#0b5c4b, #74cdb4);
  --ember: light-dark(#a83c14, #f29063);
  --ember-bg: light-dark(#fbe9e1, #2e1c14);
  --pine-bg: light-dark(#e0efea, #16302a);
  --slab: Rockwell, "Rockwell Nova", "Roboto Slab", "DejaVu Serif", "Sitka Text", Georgia, serif;
}
* { box-sizing: border-box; }
html { scroll-padding-top: 1rem; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 1rem/1.6 system-ui, sans-serif; overflow-wrap: break-word; }
a { color: var(--pine); text-underline-offset: .15em; }
:focus-visible { outline: 2px solid var(--ember); outline-offset: 2px; }
h1, h2, h3, h4 { font-family: var(--slab); line-height: 1.25; text-wrap: balance; }
h1 { font-size: clamp(1.6rem, 1.2rem + 1.8vw, 2.3rem); margin: 0 0 1rem; }
.muted, .crumb { color: var(--muted); }
.crumb { font-size: .875rem; margin: 0 0 .25rem; }
.skip { position: absolute; left: -999rem; }
.skip:focus { left: 1rem; top: 1rem; background: var(--surface); padding: .5rem 1rem; z-index: 1; }

header, main, footer { max-width: 76rem; margin: 0 auto; padding: 1rem clamp(1rem, 3vw, 2rem); }
header { display: grid; grid-template-columns: 1fr minmax(8rem, 18rem); gap: .75rem 1rem; align-items: center; }
.brand { font: 700 1.15rem/1.2 var(--slab); color: var(--ink); text-decoration: none; }
header nav { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 0 1.5rem; border-bottom: 1px solid var(--line); }
header nav a { white-space: nowrap; padding: .5rem 0; color: var(--muted); text-decoration: none; border-bottom: 3px solid transparent; }
header nav a:hover { color: var(--ink); }
header nav a[aria-current] { color: var(--ink); font-weight: 600; border-color: var(--ember); }
@media (max-width: 40rem) { header { grid-template-columns: 1fr; } header nav { gap: 0 1.1rem; } header nav a { padding: .35rem 0; } }
input[type=search] { width: 100%; font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--line); border-radius: .4rem; padding: .45rem .75rem; }
footer { color: var(--muted); font-size: .875rem; }
footer button { font: inherit; color: var(--pine); background: none; border: 0; padding: .25rem; text-decoration: underline; cursor: pointer; }

.split { display: grid; gap: 1.5rem; align-items: start; }
.split > * { min-width: 0; }
@media (min-width: 62rem) {
  .split { grid-template-columns: minmax(0, 1fr) 19rem; }
  aside { position: sticky; top: 1rem; max-height: calc(100vh - 2rem); overflow-y: auto; }
}
@media (max-width: 61.99rem) {
  .split:has(.next) aside, .split:has(.contents) aside { display: contents; }
  .next, .contents { order: -1; }
  .panel { margin-bottom: 0; }
}
.note { background: var(--surface); border: 1px solid var(--line); border-radius: .5rem; padding: clamp(1rem, 3vw, 2.25rem); }
.note > p, .note > ul, .note > ol, .note > blockquote { max-width: 70ch; }
.note h2 { font-size: 1.35rem; margin: 2rem 0 .75rem; }
.note h3 { font-size: 1.1rem; margin: 1.5rem 0 .5rem; }
.note hr { border: 0; border-top: 1px solid var(--line); margin: 1.75rem 0; }
.note hr + h2 { margin-top: 0; }
.missing { color: var(--muted); text-decoration-style: dotted; }
.tag { font-size: .875rem; }
.tags { display: flex; flex-wrap: wrap; gap: .25rem .75rem; margin: 0 0 1.25rem; }
.table { overflow-x: auto; margin: 1rem 0; }
table { border-collapse: collapse; width: 100%; font-size: .9375rem; }
th, td { text-align: left; vertical-align: top; padding: .5rem .75rem .5rem 0; border-bottom: 1px solid var(--line); overflow-wrap: normal; }
th { color: var(--muted); font-weight: 600; font-size: .875rem; white-space: nowrap; }
td:last-child { min-width: 12rem; }
blockquote { margin: 1rem 0; padding-left: 1rem; border-left: 1px solid var(--muted); color: var(--muted); }
code { background: var(--bg); border-radius: .2rem; padding: .1em .3em; font-size: .9em; }
pre { background: var(--bg); border-radius: .4rem; padding: 1rem; overflow-x: auto; }
pre code { padding: 0; }
.task { list-style: none; margin-left: -1.4rem; padding-left: 1.5rem; }
.task input { margin: 0 .5rem 0 -1.5rem; width: 1rem; height: 1rem; vertical-align: -.1em; }
.callout { background: var(--pine-bg); border-radius: .4rem; padding: .85rem 1.1rem; margin: 1rem 0; }
.callout-warning, .callout-danger, .callout-caution { background: var(--ember-bg); }
.callout-title { font-weight: 700; color: var(--pine); margin: 0 0 .35rem; }
.callout-warning > .callout-title, .callout-danger > .callout-title, .callout-caution > .callout-title { color: var(--ember); }
.callout-title + p { margin-top: 0; }
.callout > :last-child { margin-bottom: 0; }

.props { display: flex; flex-wrap: wrap; gap: .5rem 1.75rem; margin: 0 0 1rem; }
dt { color: var(--muted); font-size: .875rem; }
dt::first-letter { text-transform: uppercase; }
dd { margin: 0; }

.panel { background: var(--surface); border: 1px solid var(--line); border-radius: .5rem; padding: 1rem 1.15rem; margin-bottom: 1rem; font-size: .9375rem; }
.panel h2, .contents > summary { font: 700 1rem/1.3 var(--slab); margin: 0 0 .5rem; }
.contents:not([open]) > summary { margin: 0; }
.panel p { margin: .25rem 0; }
.panel ul { margin: .25rem 0 .5rem; padding-left: 1.1rem; }
.panel li { margin: .3rem 0; }
.panel .big { font: 700 1.25rem/1.3 var(--slab); }
.contents ul { list-style: none; padding: 0; }
.contents .l3 { padding-left: 1rem; }
summary { cursor: pointer; }
.count { color: var(--muted); font: 400 .875rem system-ui, sans-serif; }

.jump { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; margin-bottom: .5rem; }
section > h2 { font-size: 1.3rem; margin: 1.75rem 0 .75rem; }
.cards { list-style: none; margin: 0; padding: 0; display: grid; gap: 1rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr)); }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: .5rem; padding: 1rem 1.15rem; }
.card h3 { font-size: 1.125rem; margin: 0 0 .4rem; }
.card h3 a { color: var(--ink); }
.card p { margin: .4rem 0; }
.card dl { margin: .4rem 0; font-size: .9375rem; }
.card dl div { display: grid; grid-template-columns: 5.5rem 1fr; gap: .5rem; padding: .1rem 0; }
.dice { list-style: none; display: grid; grid-template-columns: repeat(5, 1fr); margin: .75rem 0 .5rem; padding: .5rem 0; border-block: 1px solid var(--line); text-align: center; }
.dice span { display: block; color: var(--muted); font-size: .8125rem; line-height: 1.2; }
.dice b { font: 700 1.15rem/1.3 var(--slab); }
.pill { display: inline-block; font: 600 .8125rem/1.5 system-ui, sans-serif; padding: 0 .5rem; border-radius: 1rem; background: var(--line); color: var(--ink); vertical-align: .15em; }
.pill[data-status=active] { background: var(--pine-bg); color: var(--pine); }
.pill[data-status=prep], .pill[data-status=at-large] { background: var(--ember-bg); color: var(--ember); }

.sessions { list-style: none; margin: 0; padding: 0; max-width: 46rem; }
.sessions li { display: grid; grid-template-columns: 3rem 1fr; padding: 1rem 0; border-top: 1px solid var(--line); }
.sessions .num { font: 700 1.9rem/1 var(--slab); color: var(--ember); }
.sessions h2 { font-size: 1.2rem; margin: 0; }
.sessions p { margin: .25rem 0 0; }
.folders { columns: 19rem; column-gap: 2rem; }
.folders section { break-inside: avoid; margin-bottom: 1.5rem; }
.folders h2 { font-size: 1rem; margin: 0 0 .25rem; }
.folders ul { list-style: none; padding: 0; margin: 0; }
.results { list-style: none; padding: 0; max-width: 46rem; }
.results li { padding: 1rem 0; border-top: 1px solid var(--line); }
.results h2 { font-size: 1.15rem; margin: 0; }
.results p { margin: .3rem 0; }
.where { font-weight: 600; margin-right: .35rem; }
mark { background: var(--ember-bg); color: var(--ember); border-radius: .15rem; }

.signin { max-width: 26rem; margin-top: 15vh; }
.button { display: inline-block; background: var(--pine); color: var(--bg); font-weight: 600; text-decoration: none; padding: .65rem 1.25rem; border-radius: .4rem; }
@media print { header, footer, aside { display: none; } .note { border: 0; padding: 0; } }
`;

export const JS = `
const contents = document.querySelector("details.contents");
if (contents && matchMedia("(min-width: 62rem)").matches) contents.open = true;

const links = document.getElementById("backlinks");
if (links) {
  fetch(links.dataset.src + "?fragment=1")
    .then((r) => (r.ok ? r.text() : Promise.reject(r.status)))
    .then((t) => (links.innerHTML = t))
    .catch(() => {}); // The plain link stays as a fallback.
}
`;

/** Changes whenever the content does, so browsers can cache each version forever. */
function versioned(path: string, body: string): string {
  let h = 5381;
  for (let i = 0; i < body.length; i++) h = ((h * 33) ^ body.charCodeAt(i)) >>> 0;
  return `${path}?v=${h.toString(36)}`;
}

export const CSS_URL = versioned("/ui/app.css", CSS);
export const JS_URL = versioned("/ui/app.js", JS);
