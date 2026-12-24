// Read the same rows that remain accessible without JavaScript and in print.
(() => {
  const graph = document.getElementById('graph')
  const map = document.getElementById('map')
  const svg = map.querySelector('svg')
  const selection = document.getElementById('selection')
  const models = new Map()
  const groups = []
  const pairs = []

  function add(tag, parent, value = '', className = '') {
    const item = document.createElement(tag)
    item.className = className
    item.textContent = value
    parent.append(item)
    return item
  }

  for (const body of document.getElementById('models').tBodies) {
    const group = []
    for (const row of body.rows) {
      const [key, title, definition, owner] = row.cells
      const id = key.textContent.trim()
      const name = title.textContent.trim()
      const button = add('button', map, name, 'model')
      button.type = 'button'
      button.setAttribute('aria-controls', 'selection')
      add('small', button, id)
      button.addEventListener('click', () => select(id))
      models.set(id, { id, name, definition, owner, button, links: [] })
      group.push(id)
    }
    while (group.length) groups.push(group.splice(0, 3))
  }

  for (const status of ['confirmed', 'pending']) {
    const rows = document.getElementById(status).querySelectorAll('tbody tr')
    document.getElementById(status + '-count').textContent = rows.length
    for (const row of rows) {
      const [key, title, note] = row.cells
      const [from, arrow, to] = key.textContent.trim().split(/\s+/)
      const a = models.get(from)
      const b = models.get(to)
      const pending = status === 'pending'
      a.links.push({ other: b, pending, note })
      b.links.push({ other: a, pending, note })
      const path = document.createElementNS(svg.namespaceURI, 'path')
      if (pending) path.classList.add('pending')
      else path.setAttribute('marker-end', 'url(#arrow)')
      if (arrow === '↔') path.setAttribute('marker-start', 'url(#arrow)')
      svg.append(path)
      const tag = add('span', map, '', 'edge ' + status)
      tag.append(...title.cloneNode(true).childNodes)
      if (pending) tag.append('？')
      tag.setAttribute('aria-hidden', 'true')
      pairs.push({ a, b, path, tag })
    }
  }

  for (const { button, links } of models.values()) {
    button.classList.toggle('unsettled', !links.some(link => !link.pending))
  }

  function select(id) {
    const current = models.get(id)
    for (const item of models.values()) item.button.setAttribute('aria-pressed', String(item === current))
    selection.replaceChildren()
    const heading = add('div', selection, '', 'model-heading')
    add('strong', heading, current.name + ' · ' + id)
    const owner = add('span', heading)
    if (current.owner.textContent.trim() === '待定') owner.textContent = '管理方待定'
    else owner.append(...current.owner.cloneNode(true).childNodes)
    add('p', selection, current.definition.textContent)
    for (const { other, pending, note } of current.links) {
      const line = add('div', selection, '', pending ? 'pair open' : 'pair')
      const link = add('button', line, other.name)
      link.type = 'button'
      add('small', link, other.id)
      link.addEventListener('click', () => {
        select(other.id)
        other.button.focus()
      })
      const description = add('div', line)
      if (pending) add('span', description, '待确认', 'badge')
      description.append(...note.cloneNode(true).childNodes)
    }
  }

  // Use document order for the layers. Each layer wraps after three models.
  function layout() {
    const width = map.clientWidth
    if (!width) return
    const narrow = width < 535
    const box = Math.min(152, Math.round(width * 0.224))
    const height = narrow ? 51 : 58
    const pitch = height + (narrow ? 55 : 58)
    const stride = (width - box) / 2 - 4
    const vertices = []
    map.style.height = (groups.length - 1) * pitch + height + 12 + 'px'
    groups.forEach((group, row) => {
      const spread = groups[row - 1]?.length === 1 && group.length === 2
      group.forEach((key, index) => {
        const item = models.get(key)
        const col = group.length === 1 ? 1 : spread ? index * 2 : index
        item.x = width / 2 + (col - 1) * stride
        item.y = 6 + height / 2 + row * pitch
        vertices.push(item)
        Object.assign(item.button.style, {
          left: item.x + 'px', top: item.y + 'px', width: box + 'px', height: height + 'px',
        })
      })
    })
    const reserved = vertices.map(v => [v.x, v.y, box, height])
    for (const { a, b, path, tag } of pairs) {
      const dx = b.x - a.x
      const dy = b.y - a.y
      const cut = Math.min((box / 2 + 1) / Math.abs(dx), (height / 2 + 1) / Math.abs(dy))
      const x = a.x + cut * dx, y = a.y + cut * dy
      const endX = b.x - cut * dx, endY = b.y - cut * dy
      // Skip intervening nodes by taking the gap between two columns or rows.
      if (Math.abs(dy) > pitch && Math.abs(dx) < stride / 2 &&
          vertices.some(v => v.x === a.x && (v.y - a.y) * (v.y - b.y) < 0)) {
        const lane = a.x + (a.x < width / 2 ? 1 : -1) * stride / 2
        path.setAttribute('d', `M${x} ${y} V${a.y + Math.sign(dy) * pitch / 2} H${lane} V${b.y - Math.sign(dy) * pitch / 2} H${endX} V${endY}`)
      } else if (dy === 0 && Math.abs(dx) > stride * 1.5) {
        const lane = a.y + (a.y < pitch ? 1 : -1) * pitch / 2
        path.setAttribute('d', `M${a.x} ${a.y} V${lane} H${b.x} V${b.y + Math.sign(lane - b.y) * (height / 2 + 1)}`)
      } else {
        path.setAttribute('d', `M${x} ${y} L${endX} ${endY}`)
      }
      tag.hidden = false
      tag.style.maxWidth = (dy === 0 ? Math.max(33, stride - box - 9) : Math.min(145, stride * 0.88)) + 'px'
      const w = tag.offsetWidth, h = tag.offsetHeight
      const length = path.getTotalLength()
      const spot = [0.5, 0.36, 0.64, 0.2, 0.8].map(t => path.getPointAtLength(t * length))
        .find(p => p.x >= w / 2 && p.x + w / 2 <= width && reserved.every(([cx, cy, cw, ch]) =>
          Math.abs(p.x - cx) >= (w + cw) / 2 || Math.abs(p.y - cy) >= (h + ch) / 2))
      if (!spot) { tag.hidden = true; continue }
      tag.style.left = spot.x + 'px'
      tag.style.top = spot.y + 'px'
      reserved.push([spot.x, spot.y, w, h])
    }
  }

  select(models.has('Attempt') ? 'Attempt' : models.keys().next().value)
  graph.hidden = false
  new ResizeObserver(layout).observe(map)
  document.fonts.ready.then(layout)
})()

// Keep the example's choices independent of the recorded first turn.
for (const demo of document.querySelectorAll('.turn-demo')) {
  function showChoice() {
    const reviewer = demo.querySelector('[name="reviewer"]:checked')
    const machine = demo.querySelector('[name="machine"]:checked')
    let text = reviewer.value + (reviewer.defaultChecked ? ' 继续' : ' 接手，')
    text += machine.defaultChecked ? '在默认的本机环境检查。' : '在 Linux 服务器上检查。'
    if (!reviewer.defaultChecked) text += '保留原会话，交接必要的上下文。'
    if (!machine.defaultChecked) text += '先确认服务器上的代码版本和访问权限。默认环境仍是本机。'
    demo.querySelector('output').textContent = text
  }
  demo.addEventListener('change', showChoice)
  demo.classList.add('ready')
  showChoice()
}
