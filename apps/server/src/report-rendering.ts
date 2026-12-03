import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ReaderError } from './sqlcipher-reader.js'

const exec = promisify(execFile)
const reportCharacters = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function escapeReportHtml(value: string) {
  return value.replace(/[&<>"']/g, character => reportCharacters[character as keyof typeof reportCharacters])
}

function reportInline(value: string) {
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^\s)]+)\)/g
  let offset = 0
  let rendered = ''
  for (const match of value.matchAll(pattern)) {
    rendered += escapeReportHtml(value.slice(offset, match.index))
    if (match[1] !== undefined) rendered += `<code>${escapeReportHtml(match[1])}</code>`
    else if (match[2] !== undefined) rendered += `<strong>${escapeReportHtml(match[2])}</strong>`
    else {
      const target = URL.parse(match[4] ?? '')
      const title = escapeReportHtml(match[3] ?? '')
      rendered += target && (target.protocol === 'https:' || target.protocol === 'http:') && !target.username && !target.password
        ? `<a href="${escapeReportHtml(target.href)}" rel="noreferrer">${title}</a>` : title
    }
    offset = match.index + match[0].length
  }
  return rendered + escapeReportHtml(value.slice(offset))
}

function tableCells(line: string) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
}

function tableSeparator(line: string) {
  return line.includes('|') && tableCells(line).every(cell => /^:?-{3,}:?$/.test(cell))
}

export function renderReportMarkdown(markdown: string) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const rendered: string[] = []
  let offset = 0
  while (offset < lines.length) {
    const line = lines[offset] ?? ''
    const next = lines[offset + 1] ?? ''
    const trimmed = line.trim()
    if (!trimmed) {
      offset++
      continue
    }
    if (trimmed.startsWith('```')) {
      const code: string[] = []
      offset++
      while (offset < lines.length && !lines[offset]!.trim().startsWith('```')) code.push(lines[offset++]!)
      if (offset < lines.length) offset++
      rendered.push(`<pre><code>${escapeReportHtml(code.join('\n'))}</code></pre>`)
      continue
    }
    if (line.includes('|') && tableSeparator(next)) {
      rendered.push(`<table><thead><tr>${tableCells(line).map(cell => `<th>${reportInline(cell)}</th>`).join('')}</tr></thead><tbody>`)
      offset += 2
      while (offset < lines.length && lines[offset]!.includes('|') && lines[offset]!.trim()) {
        rendered.push(`<tr>${tableCells(lines[offset++]!).map(cell => `<td>${reportInline(cell)}</td>`).join('')}</tr>`)
      }
      rendered.push('</tbody></table>')
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (heading) {
      const level = heading[1]!.length
      rendered.push(`<h${level}>${reportInline(heading[2]!)}</h${level}>`)
      offset++
      continue
    }
    if (trimmed.startsWith('>')) {
      const quote: string[] = []
      while (offset < lines.length && lines[offset]!.trim().startsWith('>')) {
        quote.push(reportInline(lines[offset++]!.trim().replace(/^>\s?/, '')))
      }
      rendered.push(`<blockquote>${quote.join('<br>')}</blockquote>`)
      continue
    }
    const listToken = /^([-+*]|[0-9]+\.)\s+(.+)$/.exec(trimmed)
    if (listToken) {
      const type = /\d/.test(listToken[1]!) ? 'ol' : 'ul'
      const entries: string[] = []
      while (offset < lines.length) {
        const item = /^([-+*]|[0-9]+\.)\s+(.+)$/.exec(lines[offset]!.trim())
        if (!item || (/\d/.test(item[1]!) ? 'ol' : 'ul') !== type) break
        entries.push(`<li>${reportInline(item[2]!)}</li>`)
        offset++
      }
      rendered.push(`<${type}>${entries.join('')}</${type}>`)
      continue
    }
    rendered.push(`<p>${reportInline(line)}</p>`)
    offset++
  }
  return rendered.join('\n')
}

export const summaryPage = (body: string) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
@page { size: 393px 852px; margin: 22px 20px 26px; }
@media screen { body { width: 353px; } }
body { margin: 0; font: 16px/1.65 "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; color: #172033;
  overflow-wrap: anywhere; print-color-adjust: exact; }
h1,h2,h3 { break-after: avoid; line-height: 1.4; color: #18315b; }
h1 { font-size: 24px; }
h2 { font-size: 20px; border-bottom: 1px solid #d7deea; padding-bottom: .35em; }
h3 { font-size: 17px; }
blockquote { margin: 1em 0; padding: .2em .9em; border-left: 3px solid #527bb7; background: #edf3fb; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th,td { border: 1px solid #d7deea; padding: .3em .5em; }
pre { white-space: pre-wrap; background: #f0f3f7; padding: .6em; }
a { color: #254f90; }
</style><body><main style="display: flow-root">${body}</main></body></html>`

function browserBinary() {
  const explicit = process.env.WECHAT_BOT_PDF_BROWSER
  const locations = ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA']
    .map(name => process.env[name]).filter((value): value is string => Boolean(value))
  const conventional = locations.flatMap(directory => [
    join(directory, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(directory, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ])
  const pathBinaries = (process.env.PATH ?? '').split(delimiter).map(path => path.trim().replace(/^"|"$/g, ''))
    .filter(path => isAbsolute(path)).flatMap(path => ['msedge', 'chromium', 'google-chrome'].map(name =>
      join(path, process.platform === 'win32' ? `${name}.exe` : name)))
  for (const candidate of [explicit, ...conventional, ...pathBinaries]) {
    if (!candidate || !isAbsolute(candidate)) continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Try the next installed browser.
    }
  }
  throw new ReaderError(502, '未找到 Edge 或 Chromium，无法生成 PDF')
}

export async function renderSummaryPdf(html: string, dataDir: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const browser = browserBinary()
  const cache = join(dataDir, 'chat-summary')
  mkdirSync(cache, { recursive: true })
  const temporary = mkdtempDisposableSync(join(cache, 'pdf-'))
  try {
    const page = join(temporary.path, 'summary.html')
    const pdf = join(temporary.path, 'summary.pdf')
    const common = ['--headless', '--no-first-run', '--disable-background-networking', '--disable-extensions',
      `--user-data-dir=${join(temporary.path, 'profile')}`]
    const nonce = randomUUID()
    const measure = html.replace("default-src 'none';", `default-src 'none'; script-src 'nonce-${nonce}';`)
      .replace('</body>', `<script nonce="${nonce}">document.fonts.ready.then(() => {
        document.body.dataset.printHeight = Math.ceil(document.querySelector('main').getBoundingClientRect().height);
      });</script></body>`)
    writeFileSync(page, measure, 'utf8')
    const { stdout } = await exec(browser, [...common, '--dump-dom', '--virtual-time-budget=1000', pathToFileURL(page).href],
      { windowsHide: true, timeout: 45000, maxBuffer: 4 * 1024 * 1024, signal })
    const measured = /<body data-print-height="(\d+)"/.exec(stdout)
    if (!measured) throw new ReaderError(502, '浏览器未返回正文高度')
    const height = 52 + Number(measured[1])
    writeFileSync(page, height <= 12000 ? html.replace('393px 852px', `393px ${height}px`) : html, 'utf8')
    await exec(browser, [...common, '--no-pdf-header-footer', `--print-to-pdf=${pdf}`, pathToFileURL(page).href],
      { windowsHide: true, timeout: 75000, maxBuffer: 1024 * 1024, signal })
    const bytes = readFileSync(pdf)
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new ReaderError(502, '浏览器未生成 PDF')
    return bytes
  } catch (error) {
    if (error instanceof ReaderError) throw error
    throw new ReaderError(502, '无法生成 PDF，请查看 Server 日志')
  } finally {
    temporary.remove()
  }
}
