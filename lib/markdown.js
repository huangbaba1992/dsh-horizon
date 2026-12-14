/**
 * dsh-horizon — 把 Horizon 生成的 Markdown 解析成「渲染树」。
 *
 * 为什么在 Host 侧解析：Client 只负责画，不重复实现一份 Markdown 逻辑，
 * 面板和导出的正文天然一致；上游将来改格式，这里一处跟进即可。
 *
 * 上游正文里混着三种原始 HTML（由 summarizer.py 生成，不是用户输入）：
 *   <a id="item-..."></a>            锚点
 *   <details><summary>参考链接</summary><ul><li><a href="...">…</a></li></ul></details>
 *   <li><a href="...">…</a></li>
 * 这里把它们分别变成 skip / details 块 / 链接片段。
 */

const SAFE_HREF = /^https?:\/\//i

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
}

function pushText(spans, value) {
  if (value === '') return
  const last = spans[spans.length - 1]
  if (last && last.t === 'text') last.v += value
  else spans.push({ t: 'text', v: value })
}

/** 行内：反斜杠转义、代码、粗体、斜体、链接、内联 HTML 链接与实体。 */
export function parseInline(input) {
  const text = String(input ?? '')
  const spans = []
  let index = 0
  let buffer = ''
  const flush = () => {
    if (buffer !== '') {
      pushText(spans, decodeEntities(buffer))
      buffer = ''
    }
  }

  while (index < text.length) {
    const char = text[index]

    if (char === '\\' && index + 1 < text.length) {
      buffer += text[index + 1]
      index += 2
      continue
    }

    if (char === '`') {
      const end = text.indexOf('`', index + 1)
      if (end > index + 1) {
        flush()
        spans.push({ t: 'code', v: decodeEntities(text.slice(index + 1, end)) })
        index = end + 1
        continue
      }
    }

    if (char === '*' && text[index + 1] === '*') {
      const end = text.indexOf('**', index + 2)
      if (end > index + 2) {
        flush()
        spans.push({ t: 'strong', v: parseInline(text.slice(index + 2, end)) })
        index = end + 2
        continue
      }
    }

    if (char === '*' || (char === '_' && text[index - 1] !== '_')) {
      const marker = char
      const end = text.indexOf(marker, index + 1)
      if (end > index + 1 && text[end + 1] !== marker) {
        const inner = text.slice(index + 1, end)
        if (inner.trim() !== '') {
          flush()
          spans.push({ t: 'em', v: parseInline(inner) })
          index = end + 1
          continue
        }
      }
    }

    if (char === '[') {
      const labelEnd = text.indexOf('](', index + 1)
      if (labelEnd !== -1) {
        const urlEnd = text.indexOf(')', labelEnd + 2)
        if (urlEnd !== -1) {
          const label = text.slice(index + 1, labelEnd)
          const href = text.slice(labelEnd + 2, urlEnd).trim()
          if (href.startsWith('#')) {
            // 内部链接保留标题，客户端目录按真实标题顺序定位。
            flush()
            spans.push({ t: 'text', v: label })
            index = urlEnd + 1
            continue
          }
          if (SAFE_HREF.test(href)) {
            flush()
            spans.push({ t: 'link', v: parseInline(label), href })
            index = urlEnd + 1
            continue
          }
        }
      }
    }

    if (char === '<') {
      const tag = /^<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(text.slice(index))
      if (tag) {
        flush()
        const href = decodeEntities(tag[1])
        if (SAFE_HREF.test(href)) spans.push({ t: 'link', v: parseInline(decodeEntities(tag[2])), href })
        else pushText(spans, decodeEntities(tag[2]))
        index += tag[0].length
        continue
      }
      const br = /^<br\s*\/?>/i.exec(text.slice(index))
      if (br) {
        buffer += '\n'
        index += br[0].length
        continue
      }
      const anchor = /^<\/?a\b[^>]*>/i.exec(text.slice(index))
      if (anchor) {
        index += anchor[0].length
        continue
      }
      const other = /^<\/?[a-z][^>]*>/i.exec(text.slice(index))
      if (other) {
        index += other[0].length
        continue
      }
    }

    buffer += char
    index += 1
  }
  flush()
  return spans
}

function isBlank(line) {
  return line.trim() === ''
}

function stripAnchor(line) {
  return line.replace(/<a\s+id="[^"]*"\s*><\/a>/gi, '').trim()
}

/** 解析 <details> 块：标题 + 链接列表。 */
function parseDetails(lines) {
  const joined = lines.join('\n')
  const summary = /<summary>([\s\S]*?)<\/summary>/i.exec(joined)
  const items = []
  const itemRe = /<li>([\s\S]*?)<\/li>/gi
  let match
  while ((match = itemRe.exec(joined)) !== null) {
    const inner = match[1].trim()
    const link = /<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(inner)
    if (link) {
      const href = decodeEntities(link[1])
      items.push({ text: decodeEntities(link[2]).trim(), href: SAFE_HREF.test(href) ? href : '' })
    } else {
      items.push({ text: decodeEntities(inner.replace(/<[^>]+>/g, '')).trim(), href: '' })
    }
  }
  return {
    type: 'details',
    title: decodeEntities((summary?.[1] ?? '').replace(/<[^>]+>/g, '')).trim(),
    items,
  }
}

/** 主入口：Markdown → blocks。 */
export function parseMarkdown(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  const blocks = []
  let index = 0

  const flushParagraph = paragraph => {
    const text = paragraph.join('\n').trim()
    if (text !== '') blocks.push({ type: 'para', spans: parseInline(text) })
  }

  while (index < lines.length) {
    const raw = lines[index]
    const line = raw.replace(/\s+$/g, '')

    if (isBlank(line)) {
      index += 1
      continue
    }

    // 代码块
    if (/^\s*```/.test(line)) {
      const lang = line.replace(/^\s*```/, '').trim()
      const body = []
      index += 1
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        body.push(lines[index])
        index += 1
      }
      index += 1
      blocks.push({ type: 'code', lang, text: body.join('\n') })
      continue
    }

    // 独立锚点不当作正文，目录由标题生成。
    if (/^<a\s+id="[^"]*"\s*><\/a>$/.test(line.trim())) {
      index += 1
      continue
    }

    // <details>…</details>
    if (/^<details>/i.test(line.trim())) {
      const collected = [line]
      index += 1
      while (index < lines.length && !/<\/details>/i.test(collected.at(-1))) {
        collected.push(lines[index])
        index += 1
      }
      blocks.push(parseDetails(collected))
      continue
    }

    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, spans: parseInline(stripAnchor(heading[2])) })
      index += 1
      continue
    }

    // 分隔线
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: 'hr' })
      index += 1
      continue
    }

    // 引用
    if (/^\s*>/.test(line)) {
      const quote = []
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''))
        index += 1
      }
      blocks.push({ type: 'quote', spans: parseInline(quote.join('\n').trim()) })
      continue
    }

    // 列表（不嵌套：上游只产出一层）
    const bullet = /^\s*[-*+]\s+(.*)$/
    const ordered = /^\s*(\d+)[.)]\s+(.*)$/
    if (bullet.test(line) || ordered.test(line)) {
      const isOrdered = ordered.test(line) && !bullet.test(line)
      const items = []
      while (index < lines.length) {
        const current = lines[index]
        const matchBullet = bullet.exec(current)
        const matchOrdered = ordered.exec(current)
        if (!matchBullet && !matchOrdered) break
        const content = matchBullet ? matchBullet[1] : matchOrdered[2]
        items.push(parseInline(content.replace(/\s+$/g, '')))
        index += 1
      }
      blocks.push({ type: 'list', ordered: isOrdered, items })
      continue
    }

    // 段落：吞到下一个块起始
    const paragraph = []
    while (index < lines.length) {
      const current = lines[index]
      if (isBlank(current)) break
      if (
        /^\s*```/.test(current)
        || /^#{1,6}\s+/.test(current)
        || /^\s*>/.test(current)
        || /^\s*[-*+]\s+/.test(current)
        || /^\s*\d+[.)]\s+/.test(current)
        || /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(current)
        || /^<details>/i.test(current.trim())
        || /^<a\s+id="[^"]*"\s*><\/a>$/.test(current.trim())
      ) break
      paragraph.push(current)
      index += 1
    }
    flushParagraph(paragraph)
  }

  return { blocks }
}

/** 纯文本摘要：给 agent 工具返回「预览」，避免一次塞进整篇日报。 */
export function markdownToPlain(markdown, limit = 4000) {
  const { blocks } = parseMarkdown(markdown)
  const out = []
  let total = 0
  const emit = text => {
    if (total >= limit) return
    const slice = text.slice(0, Math.max(0, limit - total))
    total += slice.length
    out.push(slice)
  }
  const toText = spans => {
    const parts = []
    for (const span of spans) {
      if (span.t === 'text') parts.push(span.v)
      else if (span.t === 'code') parts.push(`\`${span.v}\``)
      else if (span.t === 'link') parts.push(`${toText(span.v)} (${span.href})`)
      else parts.push(toText(span.v))
    }
    return parts.join('')
  }
  for (const block of blocks) {
    if (block.type === 'heading') emit(`\n${'#'.repeat(Math.min(3, block.level))} ${toText(block.spans)}\n`)
    else if (block.type === 'para') emit(`${toText(block.spans)}\n`)
    else if (block.type === 'quote') emit(`> ${toText(block.spans)}\n`)
    else if (block.type === 'list') emit(`${block.items.map((item, i) => `${block.ordered ? `${i + 1}.` : '-'} ${toText(item)}`).join('\n')}\n`)
    else if (block.type === 'code') emit(`\n${block.text}\n`)
    else if (block.type === 'details') emit(`\n${block.title}\n${block.items.map(item => `- ${item.text}${item.href ? ` ${item.href}` : ''}`).join('\n')}\n`)
    if (total >= limit) break
  }
  const text = out.join('').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function inlineText(spans) {
  return spans.map(span => Array.isArray(span.v) ? inlineText(span.v) : span.v).join('')
}

/**
 * 目录引用 blocks 的下标。只折叠能在正文中逐项对应的目录，未知格式走原始文档。
 * Markdown 和纯文本导出仍使用完整内容。
 */
export function buildOutline(blocks) {
  const headings = blocks.filter(block => block.type === 'heading')
  const level = headings.some(block => block.level === 3) ? 3 : 2
  const stories = []
  let section = ''
  let sectionIndex = -1
  const omitted = new Set()
  for (const [start, block] of blocks.entries()) {
    if (block.type !== 'heading') continue
    if (block.level === level - 1 && level === 3) {
      section = inlineText(block.spans)
      sectionIndex = start
      continue
    }
    if (block.level !== level) continue
    const link = block.spans.find(span => span.t === 'link')
    const text = inlineText(block.spans)
    const rated = /\s*(?:[⭐★🌟]\uFE0F?\s*)?(\d+(?:\.\d+)?)\s*\/\s*10\s*$/.exec(text)
    if (!link && !rated) continue
    const title = text.slice(0, rated?.index ?? text.length).trim()
    if (!title) continue
    if (sectionIndex >= 0 && blocks.slice(sectionIndex + 1, start).every(item => item.type === 'hr')) omitted.add(sectionIndex)
    sectionIndex = -1
    stories.push({ start, title, section, href: link?.href || '', score: rated?.[1] || '' })
  }
  if (!stories.length) return null
  const first = stories[0].start
  const titles = new Set(stories.map(story => story.title))
  const urls = new Set(stories.map(story => story.href).filter(Boolean))
  const sections = new Set(stories.map(story => story.section))
  for (let i = 0; i < first; i++) {
    const block = blocks[i]
    if (block.type === 'heading' && block.level === 1 && /horizon|地平线|每日速递/i.test(inlineText(block.spans))) omitted.add(i)
    if (block.type === 'list' && block.items.every(item => {
      const link = item.find(span => span.t === 'link')
      if (link && urls.has(link.href)) return true
      return titles.has(inlineText(item).replace(/\s*(?:[⭐★🌟]\uFE0F?\s*)?\d+(?:\.\d+)?\s*\/\s*10\s*$/, '').trim())
    })) {
      omitted.add(i)
      const label = blocks[i - 1]
      if (label?.type === 'para' && sections.has(inlineText(label.spans))) omitted.add(i - 1)
    }
  }
  // 仅移除文章边界的分割线，保留文章内部的分割线。
  for (const end of [...stories.map(item => item.start), blocks.length]) {
    let i = end - 1
    while (omitted.has(i)) i--
    if (blocks[i]?.type === 'hr') omitted.add(i)
  }
  for (let i = 0; i < first; i++) {
    if (blocks[i].type === 'hr' && (omitted.has(i + 1) || omitted.has(i - 1))) omitted.add(i)
  }
  return { stories, omitted: [...omitted] }
}
