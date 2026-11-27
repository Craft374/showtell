#!/usr/bin/env node
// 마크다운 파일을 옵시디언 라이브 프리뷰처럼 렌더링해 로컬 서버로 보여 주고, 저장할 때마다 화면을 갱신한다. 외부 의존성 없음.
// 실행: node serve.mjs <파일.md> [--no-open]
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { esc, openFile } from '../showtell/render.mjs'

const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp' }
const IDLE_MS = 60_000 // 탭이 하나도 연결되지 않은 채 이만큼 지나면 서버를 끈다
// 콜아웃 종류 → [색 이름, 기호] (옵시디언 기본 종류와 별칭)
const CALLOUT = {}
for (const [names, color, icon] of [
  ['note', 'blue', '✎'], ['abstract summary tldr', 'cyan', '≡'], ['info', 'blue', 'i'], ['todo', 'blue', '☐'],
  ['tip hint important', 'cyan', '✦'], ['success check done', 'green', '✓'], ['question help faq', 'yellow', '?'],
  ['warning caution attention', 'orange', '!'], ['failure fail missing', 'red', '✕'], ['danger error', 'red', '⚡'],
  ['bug', 'red', '✱'], ['example', 'purple', '☰'], ['quote cite', 'gray', '❝'],
]) for (const n of names.split(' ')) CALLOUT[n] = [color, icon]

const safeUrl = u => (/^(https?:|mailto:|#|\/|\.)/i.test(u) || !u.includes(':') ? u : '#') // javascript: 등 차단
const slug = s => s.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-')
const enc = u => encodeURI(u).replace(/#/g, '%23').replace(/\?/g, '%3F')

// ---------- 인라인 ----------
function inline(s) {
  const keep = []
  const put = h => `\u0000${keep.push(h) - 1}\u0000`
  const attr = v => esc(v.replace(/\u0000\d+\u0000/g, '')) // 속성값 안에 앞서 만든 태그가 되살아나 속성을 깨지 않게 한다
  const img = (src, alt = '') => {
    src = src.replace(/\u0000\d+\u0000/g, '')
    const m = alt.match(/^(?:(.*)\|)?(\d+)(?:x(\d+))?$/) // 옵시디언 크기 표기: ![[a.png|300]], ![설명|300](a.png)
    const size = m ? ` width="${m[2]}"${m[3] ? ` height="${m[3]}"` : ''}` : ''
    return put(`<img src="${esc(/^https?:/i.test(src) ? src : safeUrl(enc(dec(src) ?? src)))}" alt="${attr(m ? m[1] || '' : alt)}"${size} loading="lazy">`)
  }
  s = s.replace(/(`+)(.+?)\1(?!`)/g, (_, __, c) => put(`<code>${esc(c)}</code>`))
    .replace(/\\([\\`*_{}[\]()#+\-.!|=~<>%])/g, (_, c) => put(esc(c)))
    .replace(/!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_, f, a) => (path.extname(f).toLowerCase() in IMG ? img(f.trim(), a) : put(`<span class="embed">${esc(f)}</span>`)))
    .replace(/!\[([^\]]*)\]\(\s*<?((?:[^()<>\s]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/g, (_, a, u) => img(u, a))
    .replace(/\[\[([^\]|#]*)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_, f, h, a) => put(`<a class="internal-link" href="${esc(safeUrl(enc(f ? (/\.\w+$/.test(f) ? f : `${f}.md`) : '') + (h ? `#${slug(h.slice(1))}` : '')))}">${esc(a || f + (h ? ` > ${h.slice(1)}` : ''))}</a>`))
    .replace(/\[([^\]]+)\]\(\s*<?((?:[^()<>\s]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/g, (_, t, u) => `${put(`<a href="${attr(safeUrl(u))}"${/^https?:/i.test(u) ? ' target="_blank" rel="noopener"' : ''}>`)}${t}${put('</a>')}`)
    .replace(/<(https?:\/\/[^>\s]+)>|https?:\/\/[^\s<>"')\]]+/g, (m, a) => { const u = a || m; return put(`<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`) })
  s = esc(s)
    .replace(/\*\*(?=\S)(.+?)\*\*|__(?=\S)(.+?)__(?!\w)/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
    .replace(/(^|[^*\w])\*(?=[^\s*])(.+?)\*(?!\*)|(^|[^\w])_(?=[^\s_])(.+?)_(?!\w)/g, (_, p, a, q, b) => `${p ?? q}<em>${a ?? b}</em>`)
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/==(.+?)==/g, '<mark>$1</mark>')
    .replace(/(^|\s)#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu, '$1<span class="tag">#$2</span>')
  while (s.includes('\u0000')) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[i])
  return s
}

// ---------- 블록 ----------
const isFence = l => /^\s*(`{3,}|~{3,})/.exec(l)
const isList = l => /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)/.exec(l)
const isSep = l => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l || '') && l.includes('-')
const isHr = l => /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l)
const startsBlock = (l, next) => isFence(l) || /^#{1,6}\s/.test(l) || /^\s{0,3}>/.test(l) || isHr(l) || isList(l) || (l.includes('|') && isSep(next)) || /^\s*\$\$/.test(l)
const cells = l => l.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'))

function blocks(lines) {
  const out = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    let m
    if (!l.trim()) { i++; continue }
    if ((m = isFence(l))) {
      const lang = l.trim().slice(m[1].length).trim().split(/\s/)[0]
      const body = []
      for (i++; i < lines.length && !lines[i].trim().startsWith(m[1]); i++) body.push(lines[i])
      i++
      out.push(`<pre${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(body.join('\n'))}</code></pre>`)
    } else if (/^\s*\$\$/.test(l)) {
      // shortcut: 수식은 렌더링하지 않고 원문을 보여 준다. 필요해지면 KaTeX를 내장한다.
      const body = [l]
      if (!l.trim().slice(2).includes('$$')) for (i++; i < lines.length; i++) { body.push(lines[i]); if (lines[i].includes('$$')) break }
      i++
      out.push(`<pre class="math"><code>${esc(body.join('\n'))}</code></pre>`)
    } else if ((m = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(l))) {
      const h = inline(m[2])
      out.push(`<h${m[1].length} id="${esc(slug(h))}">${h}</h${m[1].length}>`)
      i++
    } else if (isHr(l)) {
      out.push('<hr>')
      i++
    } else if (/^\s{0,3}>/.test(l)) {
      const body = []
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) body.push(lines[i++].replace(/^\s{0,3}>\s?/, ''))
      const c = /^\[!([\w-]+)\]([+-]?)\s*(.*)$/.exec(body[0])
      if (!c) { out.push(`<blockquote>${blocks(body)}</blockquote>`); continue }
      const type = c[1].toLowerCase()
      const [color, icon] = CALLOUT[type] || CALLOUT.note
      const title = `<span class="callout-icon">${icon}</span><span>${c[3] ? inline(c[3]) : esc(type[0].toUpperCase() + type.slice(1))}</span>`
      const inner = body.length > 1 ? `<div class="callout-content">${blocks(body.slice(1))}</div>` : ''
      out.push(c[2]
        ? `<details class="callout" data-callout="${esc(type)}" style="--cc:var(--c-${color})"${c[2] === '+' ? ' open' : ''}><summary class="callout-title">${title}</summary>${inner}</details>`
        : `<div class="callout" data-callout="${esc(type)}" style="--cc:var(--c-${color})"><div class="callout-title">${title}</div>${inner}</div>`)
    } else if (l.includes('|') && isSep(lines[i + 1])) {
      const align = cells(lines[i + 1]).map(c => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : c.startsWith(':') ? 'left' : ''))
      const row = (r, t) => `<tr>${cells(r).map((c, k) => `<${t}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${t}>`).join('')}</tr>`
      const head = row(l, 'th')
      const rows = []
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(row(lines[i], 'td'))
      out.push(`<div class="table-wrap"><table><thead>${head}</thead><tbody>${rows.join('')}</tbody></table></div>`)
    } else if (isList(l)) {
      i = list(lines, i, out)
    } else {
      const p = [l]
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1]); i++) p.push(lines[i])
      out.push(`<p>${p.map(x => inline(x.trim())).join('<br>')}</p>`) // 옵시디언 기본값처럼 줄바꿈 한 번도 그대로 보인다
    }
  }
  return out.join('\n')
}

function list(lines, i, out) {
  const first = isList(lines[i])
  const ind = first[1].length
  const ordered = /\d/.test(first[2])
  const items = []
  while (i < lines.length) {
    const m = isList(lines[i])
    if (!m || m[1].length !== ind || /\d/.test(m[2]) !== ordered) break
    const col = m[0].length // 내용이 시작하는 칸
    const body = [lines[i].slice(col)]
    let loose = false
    for (i++; i < lines.length; i++) {
      const l = lines[i]
      if (!l.trim()) {
        const next = lines.slice(i + 1).find(x => x.trim())
        if (next === undefined || next.length - next.trimStart().length <= ind) break
        body.push('')
        loose = true
        continue
      }
      const lead = l.length - l.trimStart().length
      if (lead > ind) body.push(l.slice(Math.min(lead, col)))
      else if (!startsBlock(l, lines[i + 1]) && body[body.length - 1].trim()) body.push(l.trim()) // 들여쓰기 없이 이어 쓴 줄
      else break
    }
    const task = /^\[([ xX/-])\]\s+/.exec(body[0])
    if (task) body[0] = body[0].slice(task[0].length)
    let html = blocks(body)
    if (!loose) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1')
    items.push(task
      ? `<li class="task${task[1] === ' ' ? '' : ' done'}"><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ${html}</li>`
      : `<li>${html}</li>`)
    if (i < lines.length && !lines[i].trim()) {
      // 빈 줄 다음에 같은 목록이 이어지면 계속, 아니면 끝
      const j = lines.findIndex((x, k) => k > i && x.trim())
      const n = j > 0 && isList(lines[j])
      if (!n || n[1].length !== ind) break
      i = j
    }
  }
  const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : ''
  out.push(ordered ? `<ol${start}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`)
  return i
}

function properties(yaml) {
  const rows = []
  for (const l of yaml.split('\n')) {
    let m
    if ((m = /^([^\s:#][^:]*):\s*(.*)$/.exec(l))) rows.push([m[1].trim(), m[2].trim() ? [m[2].trim().replace(/^\[(.*)\]$/, '$1')] : []])
    else if ((m = /^\s+-\s+(.*)$/.exec(l)) && rows.length) rows[rows.length - 1][1].push(m[1].trim())
  }
  if (!rows.length) return ''
  const val = (k, vs) => {
    const list = vs.length === 1 && /^(tags|aliases|cssclasses)$/.test(k) ? vs[0].split(',').map(v => v.trim()) : vs
    return list.map(v => v.replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean)
      .map(v => (k === 'tags' ? `<span class="tag">#${esc(v.replace(/^#/, ''))}</span>` : `<span class="prop-v">${inline(v)}</span>`)).join(' ')
  }
  return `<div class="props"><div class="props-h">속성</div>${rows.map(([k, vs]) => `<div class="prop"><span class="prop-k">${esc(k)}</span><span class="prop-vs">${val(k, vs)}</span></div>`).join('')}</div>`
}

// shortcut: 각주·노트 임베드(![[노트]])·mermaid·코드 색 강조는 원문/이름만 보여 준다. 요청이 오면 추가한다.
export function mdToHtml(src) {
  src = String(src).replace(/^﻿/, '').replace(/\u0000/g, '') // NUL은 자리표시자와 겹친다.replace(/\r\n?/g, '\n')
  let props = ''
  const fm = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src)
  if (fm) { props = properties(fm[1]); src = src.slice(fm[0].length) }
  // 코드 블록 밖에서만: 여러 줄 %% 주석을 지우고, 줄 앞 탭을 공백 4칸으로 바꾼다 (옵시디언은 목록 들여쓰기에 탭을 쓴다)
  const lines = []
  let fence = null, comment = false
  for (const raw of src.split('\n')) {
    let l = raw
    if (!fence && !comment) {
      const m = isFence(l)
      if (m) fence = m[1]
    } else if (fence && l.trim().startsWith(fence)) { lines.push(l); fence = null; continue }
    if (fence) { lines.push(l); continue }
    l = l.replace(/^\t+/, t => '    '.repeat(t.length))
    if (comment) { const k = l.indexOf('%%'); if (k < 0) continue; l = l.slice(k + 2); comment = false }
    l = l.replace(/%%.*?%%/g, '')
    const k = l.indexOf('%%')
    if (k >= 0 && !/`[^`]*%%/.test(l)) { comment = true; l = l.slice(0, k); if (!l.trim()) continue }
    lines.push(l)
  }
  return props + blocks(lines)
}

// ---------- 페이지 ----------
const CSS = `
:root{--bg:#fff;--bg2:#f6f6f6;--tx:#222;--tx2:#5c5c5c;--tx3:#ababab;--line:#e3e3e3;--accent:#705dcf;--code:#fafafa;--mark:rgba(255,208,0,.4);
--c-blue:8,109,221;--c-cyan:0,191,188;--c-green:8,185,78;--c-yellow:224,172,0;--c-orange:236,117,0;--c-red:233,49,71;--c-purple:120,82,238;--c-gray:158,158,158;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#1e1e1e;--bg2:#262626;--tx:#dadada;--tx2:#b3b3b3;--tx3:#666;--line:#363636;--accent:#a88bfa;--code:#262626;--mark:rgba(255,208,0,.35);
--c-blue:2,122,255;--c-cyan:83,223,221;--c-green:68,207,110;--c-yellow:224,222,113;--c-orange:233,151,63;--c-red:251,70,76;--c-purple:168,130,255}}
*{box-sizing:border-box}
html{background:var(--bg);color:var(--tx);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Apple SD Gothic Neo","Noto Sans KR",Inter,sans-serif;-webkit-font-smoothing:antialiased}
body{margin:0}
main{max-width:740px;margin:0 auto;padding:48px 28px 30vh}
.inline-title{font-size:2em;font-weight:700;line-height:1.2;margin:0 0 .6em;word-break:break-word}
.status{position:fixed;top:10px;right:12px;font-size:12px;color:var(--tx3)}
.status.off{color:rgb(var(--c-red))}
h1,h2,h3,h4,h5,h6{line-height:1.3;margin:1.4em 0 .5em;font-weight:700}
h1{font-size:1.8em}h2{font-size:1.6em}h3{font-size:1.42em}h4{font-size:1.27em}h5{font-size:1.12em}h6{font-size:1em;color:var(--tx2)}
p{margin:0 0 1em}
a{color:var(--accent);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--accent) 40%,transparent);text-underline-offset:2px}
strong{font-weight:700}
mark{background:var(--mark);color:inherit;border-radius:2px;padding:0 1px}
del{color:var(--tx2)}
code{font:.875em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);border:1px solid var(--line);border-radius:4px;padding:.1em .3em;color:rgb(var(--c-red))}
pre{position:relative;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:14px 16px;overflow-x:auto;margin:0 0 1em}
pre code{background:none;border:0;padding:0;color:var(--tx);font-size:.85em}
pre[data-lang]::after{content:attr(data-lang);position:absolute;top:6px;right:10px;font-size:11px;color:var(--tx3)}
pre.math code{color:var(--tx2)}
blockquote{margin:0 0 1em;padding:0 0 0 1em;border-left:2px solid var(--accent);color:var(--tx2)}
hr{border:0;border-top:2px solid var(--line);margin:2em 0}
ul,ol{margin:0 0 1em;padding-left:1.6em}
li{margin:.15em 0}
li>ul,li>ol{margin:0}
li::marker{color:var(--tx3)}
li.task{list-style:none}
li.task>input{margin:0 .35em 0 -1.35em;vertical-align:-.1em;accent-color:var(--accent);width:1em;height:1em}
li.task.done{color:var(--tx3);text-decoration:line-through}
img{max-width:100%;height:auto;border-radius:4px}
.table-wrap{overflow-x:auto;margin:0 0 1em}
table{border-collapse:collapse;font-size:.94em}
th,td{border:1px solid var(--line);padding:6px 12px;text-align:left;vertical-align:top}
th{background:var(--bg2);font-weight:600}
.tag{display:inline-block;font-size:.85em;line-height:1.5;padding:0 .6em;border-radius:1em;color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,transparent)}
.embed{display:inline-block;padding:.1em .6em;border-left:2px solid var(--accent);color:var(--tx2);background:var(--bg2)}
.embed::before{content:"↪ "}
.callout{--cc:var(--c-blue);margin:0 0 1em;padding:12px 16px;border-radius:6px;background:rgba(var(--cc),.1);border-left:0}
.callout-title{display:flex;gap:8px;align-items:baseline;font-weight:600;color:rgb(var(--cc))}
summary.callout-title{cursor:pointer;list-style:none}
summary.callout-title::-webkit-details-marker{display:none}
summary.callout-title::after{content:"›";margin-left:4px;transition:transform .15s}
details[open]>summary.callout-title::after{transform:rotate(90deg)}
.callout-icon{width:1.1em;text-align:center;flex:none}
.callout-content{margin-top:8px}
.callout-content>:last-child{margin-bottom:0}
.props{margin:0 0 2em;padding:10px 0;border-bottom:1px solid var(--line);font-size:.9em}
.props-h{color:var(--tx3);font-size:.85em;margin-bottom:6px}
.prop{display:flex;gap:12px;padding:3px 0}
.prop-k{flex:0 0 140px;color:var(--tx2);overflow:hidden;text-overflow:ellipsis}
.prop-vs{display:flex;flex-wrap:wrap;gap:4px 8px}
@media (max-width:600px){main{padding:32px 18px 30vh}.prop-k{flex-basis:96px}}
@media print{.status{display:none}main{padding:0}}
`
const CLIENT = `
const main=document.querySelector('.markdown-body'),st=document.querySelector('.status')
const es=new EventSource('/__events?f='+encodeURIComponent(location.pathname))
// 바뀐 블록만 갈아 끼운다: 위쪽 이미지가 다시 로드되며 스크롤이 튀지 않고, 펼친 콜아웃도 유지된다
let prev=[...main.children].map(x=>x.outerHTML)
es.onmessage=e=>{const t=document.createElement('template');t.innerHTML=JSON.parse(e.data);const a=[...main.children],b=[...t.content.children],next=b.map(x=>x.outerHTML)
let s=0;while(s<a.length&&s<b.length&&prev[s]===next[s])s++
let i=a.length,j=b.length;while(i>s&&j>s&&prev[i-1]===next[j-1]){i--;j--}
a.slice(s,i).forEach(x=>x.remove());b.slice(s,j).forEach(x=>main.insertBefore(x,a[i]||null));prev=next
st.textContent='갱신됨 '+new Date().toLocaleTimeString()}
es.onopen=()=>{st.className='status';st.textContent='실시간 연결됨'}
es.onerror=()=>{st.className='status off';st.textContent='연결 끊김 — 서버가 꺼졌습니다'}
`
const page = (title, body) => `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body><span class="status" aria-live="polite"></span><main><div class="inline-title">${esc(title)}</div><article class="markdown-body">${body}</article></main><script>${CLIENT}</script></body></html>`

// ---------- 서버 ----------
const vaultOf = dir => { for (let d = dir; ; d = path.dirname(d)) { if (fs.existsSync(path.join(d, '.obsidian'))) return d; if (path.dirname(d) === d) return null } }
const dec = s => { try { return decodeURIComponent(s) } catch { return null } }
const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const readMd = f => { try { return mdToHtml(fs.readFileSync(f, 'utf8')) } catch (e) { return `<div class="callout" style="--cc:var(--c-red)"><div class="callout-title">파일을 읽을 수 없습니다</div><div class="callout-content"><p>${esc(e.message)}</p></div></div>` } }

function serve(file, { open = true } = {}) {
  const abs = path.resolve(file)
  const vault = vaultOf(path.dirname(abs))
  const root = vault || path.dirname(abs)
  let clients = 0, idle
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => { console.log('  열린 탭이 없어 서버를 끕니다.'); process.exit(0) }, IDLE_MS) }
  // 요청 경로 → 보관함 안의 .md·이미지 파일. 옵시디언처럼 그 자리에 없으면 보관함 전체에서 파일 이름으로 찾는다 (보관함일 때만: 큰 폴더를 훑지 않기 위해)
  const locate = rel => {
    const f = rel && path.join(root, rel)
    const ext = f && path.extname(f).toLowerCase()
    if (!f || !inside(root, f) || !(ext === '.md' || ext in IMG)) return null
    if (fs.existsSync(f) || !vault) return f
    try { const hit = fs.readdirSync(root, { recursive: true }).find(x => !/(^|[\\/])\./.test(x) && path.basename(x) === path.basename(f)); return hit ? path.join(root, hit) : f } catch { return f }
  }

  const server = http.createServer((req, res) => {
    // 다른 사이트가 DNS 재바인딩으로 이 서버를 읽지 못하게 Host를 확인한다
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) { res.writeHead(403).end(); return }
    const url = new URL(req.url, 'http://x')
    const rel = dec(url.pathname)
    if (rel === '/') { res.writeHead(302, { location: enc('/' + path.relative(root, abs).split(path.sep).join('/')) }).end(); return }
    if (rel === '/__events') {
      const f = locate(dec(url.searchParams.get('f') || ''))
      if (!f || !f.endsWith('.md')) { res.writeHead(404).end(); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(': ok\n\n') // 헤더를 바로 보내야 onopen이 온다
      clients++; clearTimeout(idle)
      const push = (cur, prev) => { if (cur.mtimeMs !== prev.mtimeMs) res.write(`data: ${JSON.stringify(readMd(f))}\n\n`) }
      fs.watchFile(f, { interval: 300 }, push) // fs.watch는 이름을 바꿔 저장하는 편집기(vim, 옵시디언)에서 첫 저장 뒤 끊긴다
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
      req.on('close', () => { fs.unwatchFile(f, push); clearInterval(ping); if (--clients === 0) arm() })
      return
    }
    const f = locate(rel)
    const ext = f && path.extname(f).toLowerCase()
    if (!f || !fs.existsSync(f)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('파일이 없습니다'); return }
    if (ext === '.md') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page(path.basename(f, '.md'), readMd(f)))
      return
    }
    res.writeHead(200, { 'content-type': IMG[ext], 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'cache-control': 'no-store' })
    fs.createReadStream(f).on('error', () => res.end()).pipe(res)
  })
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`
    console.log(`✓ Showtell md: ${url}\n  파일: ${abs}\n  저장할 때마다 화면이 갱신됩니다. 탭을 닫고 ${IDLE_MS / 1000}초가 지나면 서버가 꺼집니다.`)
    if (open) { openFile(url); console.log('  브라우저로 열었습니다. 다시 열지 마세요.') }
    arm()
  })
}

function main(argv) {
  const file = argv.find(a => !a.startsWith('--'))
  if (!file) { console.error('사용법: node serve.mjs <파일.md> [--no-open]'); process.exit(2) }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { console.error(`✗ 파일이 없습니다: ${file}`); process.exit(1) }
  if (path.extname(file).toLowerCase() !== '.md') { console.error(`✗ .md 파일만 열 수 있습니다: ${file}`); process.exit(1) }
  serve(file, { open: !argv.includes('--no-open') })
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
