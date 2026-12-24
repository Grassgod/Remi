// Only the catalog and marked asset contents are generated. Authors edit HTML directly.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const base = path.join(root, 'docs')
const index = 'index.html'
const required = [index, 'domain-model.html', 'maintenance.html']
const catalog = /<!-- catalog:start -->[\s\S]*?<!-- catalog:end -->/g
const problems = []
const report = (file, text) => problems.push(`docs/${file} · ${text}`)
const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const plain = html => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')

// Only read simple quoted attributes. Examples in <pre> use escaped markup.
function attrs(tag) {
  return Object.fromEntries([...tag.matchAll(/\s([\w-]+)\s*=\s*(["'])(.*?)\2/gs)]
    .map(([, name, , value]) => [name.toLowerCase(), value.replaceAll('&amp;', '&')]))
}

function staticMarkup(raw) {
  return raw.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2>/gi, '$1')
}

function readPages() {
  const pages = new Map()
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = path.join(entry.parentPath, entry.name)
    const file = path.relative(base, full).split(path.sep).join('/')
    if (/\.mdx?$/i.test(file)) report(file, '请直接使用 HTML 编写专题')
    if (!file.endsWith('.html')) continue
    const raw = readFileSync(full, 'utf8')
    const html = staticMarkup(raw)
    const meta = new Map()
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
      const { name, content } = attrs(tag)
      if (name && content) meta.set(name, content.trim())
    }
    const title = plain(html.match(/<title>([^<]*)<\/title>/i)?.[1] || '')
    const description = meta.get('description')
    const patterns = (meta.get('doc-sources') || '').split(/\s+/).filter(Boolean)
    const order = Number(meta.get('doc-order') || 100)
    const section = meta.get('doc-section') || ''
    if (!title || !/<h1\b/i.test(html)) report(file, '缺少 title 或 h1')
    if (file !== index && !description) report(file, '缺少 description')
    if (!Number.isFinite(order)) report(file, 'doc-order 应为数字')
    for (const pattern of patterns) {
      if (pattern.startsWith('/') || pattern.split('/').includes('..') || pattern.includes('\\') ||
          pattern.split('/').some(part => part.includes('**') && part !== '**')) {
        report(file, '无效的 doc-sources 路径 ' + pattern)
      }
    }
    pages.set(file, { file, raw, html, title, description, order, section, patterns })
  }
  for (const file of required) if (!pages.has(file)) report(file, '缺少文档入口')
  return pages
}

// A single-file preview may not have access to any sibling files.
function embedAssets({ file, html }, raw) {
  for (const [tag] of html.matchAll(/<(?:link|script)\b[^>]*>/gi)) {
    const { rel, src } = attrs(tag)
    if (rel?.toLowerCase() === 'stylesheet' || src !== undefined) {
      report(file, '单文件预览无法加载外部样式或脚本，请使用 data-doc-asset')
    }
  }
  const seen = new Set()
  const blocks = /<!--[\s\S]*?-->|(<(style|script)\b[^>]*>)[\s\S]*?(<\/\2>)/gi
  const result = raw.replace(blocks, (block, start, tag, end) => {
    if (!start) return block
    const name = attrs(start)['data-doc-asset']
    if (name === undefined) return block
    const extension = tag.toLowerCase() === 'style' ? '.css' : '.js'
    if (!/^[\w.-]+$/.test(name) || !name.endsWith(extension) || seen.has(name)) {
      report(file, '无效或重复的嵌入资源 ' + name)
      return block
    }
    seen.add(name)
    const source = readFileSync(path.join(base, 'assets', name), 'utf8').trimEnd()
    if (!source || /<\/(?:style|script)\b/i.test(source)) report(file, '无法嵌入资源 ' + name)
    return start + '\n' + source + '\n' + end
  })
  const requiredAssets = file === 'domain-model.html' ? ['docs.css', 'model.css', 'model.js'] : ['docs.css']
  for (const name of requiredAssets) if (!seen.has(name)) report(file, '缺少嵌入资源 ' + name)
  return result
}

function makeIndex(home, topics) {
  if (home.raw.match(catalog)?.length !== 1) throw new Error('首页必须有一对 catalog:start 和 catalog:end 标记')
  const groups = new Map([['', []]])
  const lines = ['<!-- catalog:start -->']
  for (const topic of topics) {
    if (!groups.has(topic.section)) groups.set(topic.section, [])
    const group = groups.get(topic.section)
    if (group.some(p => p.title === topic.title)) report(topic.file, '同一栏目下的标题重复')
    group.push(topic)
  }
  for (const [section, entries] of groups) {
    if (section) lines.push(`<h2>${escape(section)}</h2>`)
    for (const entry of entries) {
      const href = entry.file.split('/').map(encodeURIComponent).join('/')
      lines.push(`<a class="topic" href="${href}"><strong>${escape(entry.title)}</strong><span>${escape(entry.description)}</span></a>`)
    }
  }
  lines.push('<!-- catalog:end -->')
  return home.raw.replace(catalog, () => lines.join('\n    '))
}

function checkLinks(pages) {
  const links = []
  for (const page of pages.values()) {
    page.ids = new Set()
    for (const [tag] of page.html.matchAll(/<[a-z][^>]*>/gi)) {
      const { id, href, src } = attrs(tag)
      if (id && page.ids.has(id)) report(page.file, '重复的元素 ID ' + id)
      if (id) page.ids.add(id)
      for (const ref of [href, src]) if (ref !== undefined) links.push([page.file, ref])
    }
  }
  for (const [file, ref] of links) {
    if (/^(?:https?:|mailto:|data:|tel:|\/\/)/i.test(ref)) continue
    try {
      const target = new URL(ref, new URL(file.split('/').map(encodeURIComponent).join('/'), 'https://repo.local/docs/'))
      if (target.origin !== 'https://repo.local' || ref.startsWith('/')) throw new Error()
      const name = decodeURIComponent(target.pathname.slice(1))
      const full = path.resolve(root, name)
      if (path.relative(root, full).startsWith('..') || !statSync(full).isFile()) throw new Error()
      const dest = pages.get(path.relative(base, full).split(path.sep).join('/'))
      if (dest && target.hash && !dest.ids.has(decodeURIComponent(target.hash.slice(1)))) throw new Error()
    } catch {
      report(file, '无法定位本地链接 ' + ref)
    }
  }
}

function checkModel({ file, html }) {
  // Keep the table grammar in sync with the guide. No second model data file.
  function rows(id, count) {
    const table = [...html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/gi)]
      .find(match => attrs(match[1]).id === id)
    const result = []
    for (const [, body] of (table?.[2] || '').matchAll(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/gi)) {
      for (const [, row] of body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(m => plain(m[1]))
        if (cells.length !== count || cells.includes('')) report(file, id + ' 表中有缺列或空值')
        else result.push(cells)
      }
    }
    if (!table || !/<tbody\b/i.test(table[2])) report(file, '缺少表格或 tbody ' + id)
    return result
  }
  const ids = new Set()
  for (const [key] of rows('models', 4)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || ids.has(key)) report(file, '无效或重复的模型 ' + key)
    ids.add(key)
  }
  if (!ids.size) report(file, '至少需要一个模型')
  const pairs = new Set()
  for (const status of ['confirmed', 'pending']) {
    for (const [text] of rows(status, 3)) {
      const [from, direction, to, extra] = text.split(' ')
      const arrows = status === 'pending' ? ['—'] : ['→', '↔']
      if (!ids.has(from) || !ids.has(to) || extra || !arrows.includes(direction) || from === to) {
        report(file, '无效的关系或模型引用 ' + text)
      }
      const key = [from, to].sort().join(' ')
      if (pairs.has(key)) report(file, '重复或状态冲突的关系 ' + text)
      pairs.add(key)
    }
  }
}

function changedPaths() {
  function git(...args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
  }
  return [...new Set([
    ...git('diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
  ])].sort()
}

function affected(paths, topics) {
  for (const file of paths) {
    const hits = topics.filter(p => file === 'docs/' + p.file || p.patterns.some(g => path.posix.matchesGlob(file, g)))
    const read = hits.map(p => 'docs/' + p.file)
    if (file === 'AGENTS.md') read.unshift('修改前须获人工同意')
    console.log(`${file} → ${read.join('、') || '待核对，未匹配专题'}`)
  }
}

function run([command = 'check', ...paths]) {
  if (!['check', 'build', 'affected'].includes(command) || (command !== 'affected' && paths.length)) {
    throw new Error('用法 node scripts/docs.mjs build | check | affected [路径 ...]')
  }
  const pages = readPages()
  if (problems.length) throw new Error(problems.join('\n'))
  const home = pages.get(index)
  const topics = [...pages.values()].filter(p => p !== home).sort((a, b) => a.order - b.order || a.file.localeCompare(b.file, 'en'))
  if (command === 'affected') return affected(paths.length ? paths : changedPaths(), topics)
  const generated = makeIndex(home, topics)
  if (command === 'build') home.html = staticMarkup(generated)
  else if (generated !== home.raw) report(index, '目录过期，请运行 node scripts/docs.mjs build')
  const changes = new Map()
  for (const page of pages.values()) {
    const raw = page === home && command === 'build' ? generated : page.raw
    const embedded = embedAssets(page, raw)
    if (embedded === page.raw) continue
    if (command === 'build') changes.set(page.file, embedded)
    else report(page.file, '嵌入资源过期，请运行 node scripts/docs.mjs build')
  }
  checkModel(pages.get('domain-model.html'))
  checkLinks(pages)
  if (problems.length) throw new Error(problems.join('\n'))
  for (const [file, content] of changes) writeFileSync(path.join(base, file), content)
  console.log(`文档检查通过，共 ${topics.length} 个专题。${command === 'build' ? '目录和嵌入资源已同步。' : ''}`)
}

try { run(process.argv.slice(2)) }
catch (error) { console.error(error.message); process.exitCode = 1 }
