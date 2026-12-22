// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f5f4f0; --fg: #1d1c19; --muted: #67635a; --line: #e1ddd3; --card: #fffefa;
  --accent: #1f5f55; --accent-fg: #fff; --soft: #ebe7dd;
  --open: #1f5f55; --pending: #9a5d07; --solved: #5d5a52; --late: #b3261e;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #151513; --fg: #ebe8e0; --muted: #a29d91; --line: #2f2d28; --card: #1c1b18;
    --accent: #6cc3b2; --accent-fg: #0c1916; --soft: #2a2823;
    --open: #6cc3b2; --pending: #e5a54c; --solved: #a29d91; --late: #f2867f;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.5; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 72rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.2rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: 1rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
.who { display: flex; gap: .7rem; align-items: center; font-size: .9rem; }
main { max-width: 72rem; margin: 0 auto; padding: 1.2rem 1rem 3rem; }
h1 { font-size: 1.4rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1rem; margin: 0 0 .4rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .9rem 1rem; }
.narrow { max-width: 30rem; margin: 2rem auto; }
.stack > * + * { margin-top: .8rem; }
section.card { margin-bottom: 1rem; }
.head { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap; }
.filters { display: flex; flex-wrap: wrap; gap: .6rem; align-items: end; margin: .6rem 0 1rem; }
.filters label { margin: 0; }
ul.tickets { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
ul.tickets > li { display: flex; gap: 1rem; justify-content: space-between; padding: .7rem 1rem; border-bottom: 1px solid var(--line); }
ul.tickets > li:last-child { border-bottom: 0; }
.t-main { min-width: 0; flex: 1; }
.t-main a.title { color: var(--fg); font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
.t-main a.title:hover { text-decoration: underline; }
.t-side { display: flex; flex-direction: column; align-items: flex-end; gap: .2rem; text-align: right; }
.meta { display: flex; flex-wrap: wrap; gap: .2rem .8rem; align-items: center; font-size: .82rem; color: var(--muted); }
.status { display: inline-block; border-radius: 999px; padding: 0 .55rem; font-size: .74rem; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; }
.s-open { color: var(--open); } .s-pending { color: var(--pending); } .s-solved { color: var(--solved); }
.badge { font-size: .72rem; border: 1px solid var(--line); border-radius: 4px; padding: 0 .35rem; color: var(--muted); white-space: nowrap; }
.badge.late { color: var(--late); border-color: var(--late); font-weight: 600; }
.ticket-grid { display: grid; gap: 1rem; grid-template-columns: minmax(0, 2fr) minmax(16rem, 1fr); margin-top: 1rem; }
.msg { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .7rem .9rem; }
.msg.team { border-left: 3px solid var(--accent); }
.msg header { display: flex; flex-wrap: wrap; gap: .4rem; align-items: baseline; margin-bottom: .3rem; }
.prose { overflow-wrap: anywhere; }
.prose pre, pre.body { overflow-x: auto; background: var(--soft); padding: .7rem; border-radius: 6px; white-space: pre-wrap; }
.prose code, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; overflow-wrap: anywhere; }
.prose blockquote { margin: .3rem 0; padding-left: .8rem; border-left: 3px solid var(--line); color: var(--muted); }
.mention { background: var(--soft); border-radius: 4px; padding: 0 .2rem; }
dl.clocks { display: grid; grid-template-columns: auto 1fr; gap: .2rem .8rem; margin: 0; font-size: .9rem; }
dl.clocks dt { color: var(--muted); }
dl.clocks dd { margin: 0; overflow-wrap: anywhere; }
ul.activity { list-style: none; padding: 0; margin: 0; font-size: .85rem; }
ul.activity li { padding: .25rem 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
form.inline { display: inline; }
.buttons { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; }
label { display: block; font-size: .85rem; font-weight: 600; margin: .3rem 0 .2rem; }
label.check { display: flex; gap: .4rem; align-items: center; font-weight: 400; }
input[type=text], input[type=search], select {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: .4rem .55rem;
}
.filters input[type=search], .filters input[type=date], .filters select { width: auto; min-width: 9rem; }
button, .button { font: inherit; background: var(--accent); color: var(--accent-fg); border: 0; border-radius: 6px; padding: .4rem .85rem; cursor: pointer; text-decoration: none; display: inline-block; }
button.secondary { background: var(--fg); color: var(--bg); }
button.quiet { background: none; color: var(--accent); padding: 0; text-decoration: underline; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.row { display: flex; gap: .6rem; align-items: end; flex-wrap: wrap; }
.row > label { flex: 1; min-width: 10rem; }
.grid-form { display: grid; gap: .2rem .8rem; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); align-items: end; }
.secret { font-family: ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; background: var(--soft); padding: .4rem .6rem; border-radius: 6px; }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
details > summary { cursor: pointer; color: var(--accent); }
.empty { color: var(--muted); }
.pager { display: flex; gap: 1rem; }
@media (max-width: 48rem) {
  .ticket-grid { grid-template-columns: 1fr; }
  ul.tickets > li { flex-direction: column; gap: .3rem; }
  .t-side { flex-direction: row; flex-wrap: wrap; align-items: center; text-align: left; }
  table { display: block; overflow-x: auto; }
}
`;
