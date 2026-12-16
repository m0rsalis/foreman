// Stand-in elements for the ops pane: build the same plain-data tree the
// surfaces get, and print it as text (for the self-test and test/preview.mjs).
// The text preview draws borders, chips ([ ]), buttons ([Label]), rows side by
// side, space-between rows padded to the pane's width, wrapped text and left
// padding (a padded Box wraps its text in the narrower room, under itself), so
// the layout can be judged without a terminal.

const make = type => props => ({ type, props: props ?? {} })

export const textUi = {
  Box: make('Box'),
  Text: make('Text'),
  Button: make('Button'),
  Markdown: make('Markdown'),
  Link: make('Link'),
}

/** The pane's width in columns for the wrapped rows of the preview. */
export const PANE_COLUMNS = 56

function inline(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string') return node
  const { type, props } = node
  const children = props.children ?? []
  switch (type) {
    case 'Text': {
      let text = children.map(inline).join('')
      if (props.wrap === 'truncate-end' && [...text].length > PANE_COLUMNS - 6) text = `${[...text].slice(0, PANE_COLUMNS - 7).join('')}…`
      return props.backgroundColor ? `[${text.trim()}]` : text
    }
    case 'Button':
      return `[${props.label}]`
    case 'Link':
      // A terminal without OSC 8 hyperlinks: the text, then the URL (the worst case for width).
      return children.length > 0 ? `${children.map(inline).join('')} ${props.href}` : (props.label ?? props.href)
    case 'Markdown':
      return props.text
    case 'Box':
      return children.map(inline).join(props.flexDirection === 'row' ? ' '.repeat(props.columnGap ?? 0) : '\n')
    default:
      return `<${type}?>`
  }
}

const width = lines => Math.max(0, ...lines.map(l => [...l].length))

/** Word-wraps a line at `cols` columns. */
function wrapLine(line, cols = PANE_COLUMNS) {
  const out = []
  let rest = line
  while ([...rest].length > cols) {
    const head = [...rest].slice(0, cols + 1).join('')
    const cut = head.lastIndexOf(' ')
    const at = cut > 0 ? cut : cols
    out.push([...rest].slice(0, at).join('').trimEnd())
    rest = [...rest].slice(at).join('').trimStart()
  }
  out.push(rest)
  return out
}

/**
 * Left blocks, then the last one flush right at the pane's width; the left text
 * gives way. As in a flex row, nothing parts them but `columnGap`.
 */
function spread(blocks, gap, cols) {
  if (blocks.length < 2 || blocks.some(b => b.length !== 1)) return [blocks.map(b => b.join(' ')).join('   ')]
  const right = blocks[blocks.length - 1][0]
  let left = blocks.slice(0, -1).map(b => b[0]).join(' ')
  const room = cols - [...right].length - gap
  if ([...left].length > room) left = `${[...left].slice(0, Math.max(0, room - 1)).join('')}…`
  return [`${left}${' '.repeat(Math.max(gap, cols - [...left].length - [...right].length))}${right}`]
}
const pad = (line, w) => line + ' '.repeat(Math.max(0, w - [...line].length))

function row(blocks, gap, wrap) {
  const rows = []
  let current = []
  let used = 0
  for (const block of blocks) {
    const w = width(block)
    if (wrap && current.length > 0 && used + gap + w > PANE_COLUMNS) {
      rows.push(current)
      current = []
      used = 0
    }
    used += (current.length > 0 ? gap : 0) + w
    current.push(block)
  }
  if (current.length > 0) rows.push(current)
  const out = []
  for (const r of rows) {
    const height = Math.max(...r.map(b => b.length))
    for (let i = 0; i < height; i++) out.push(r.map(b => pad(b[i] ?? '', width(b))).join(' '.repeat(gap)).trimEnd())
  }
  return out
}

/** The tree as lines of text, `cols` columns wide. */
export function toText(node, cols = PANE_COLUMNS) {
  if (node === null || node === undefined || node === false) return []
  if (typeof node === 'string') return [node]
  const { type, props } = node
  const lines = []
  if (props.marginTop) lines.push('')
  if (type !== 'Box') {
    const text = inline(node).split('\n')
    lines.push(...(type === 'Text' && props.wrap === 'wrap' ? text.flatMap(l => wrapLine(l, cols)) : text))
    return lines
  }
  const left = typeof props.paddingLeft === 'number' ? props.paddingLeft : 0
  const blocks = (props.children ?? []).map(child => toText(child, cols - left)).filter(b => b.length > 0)
  let body
  if (props.flexDirection === 'row') {
    if (props.justifyContent === 'space-between') {
      body = spread(blocks, props.columnGap ?? 0, cols)
    } else {
      body = row(blocks, props.columnGap ?? 0, props.flexWrap === 'wrap')
    }
  } else {
    body = blocks.flat()
  }
  if (typeof props.width === 'number') {
    const w = props.width - (props.borderStyle ? 2 : 0)
    body = body.map(l => (props.alignItems === 'center' ? ' '.repeat(Math.floor((w - [...l].length) / 2)) + l : l)).map(l => pad(l, w))
  }
  if (props.borderStyle) {
    const w = width(body) + (props.paddingX ?? 0) * 2
    const side = ' '.repeat(props.paddingX ?? 0)
    body = [`╭${'─'.repeat(w)}╮`, ...body.map(l => `│${side}${pad(l, w - side.length * 2)}${side}│`), `╰${'─'.repeat(w)}╯`]
  }
  if (left > 0) body = body.map(l => `${' '.repeat(left)}${l}`)
  lines.push(...body)
  return lines
}

/** Every element of a type in the tree, depth first. */
export function findAll(node, type) {
  if (node === null || typeof node !== 'object') return []
  const own = node.type === type ? [node] : []
  return own.concat(...(node.props.children ?? []).map(child => findAll(child, type)))
}
