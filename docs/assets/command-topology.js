// Read-only documentation example. The visible grant lists, not the drawing or the
// query buttons, are the source for both the arrows and the permission answers.
;(() => {
  const names = { you: '你', main: '主 Agent', a: 'A', b: 'B' }
  const positions = { you: [14, 9, '你'], main: [164, 9, '主 Agent'], a: [14, 97, 'A · 评审'], b: [164, 97, 'B · 开发'] }
  const routes = {
    'you:main': 'M125 28 H160',
    'main:a': 'M198 49 V61 Q198 71 188 71 H80 Q69 71 69 82 V93',
    'main:b': 'M219 49 V93',
    'a:b': 'M125 116 H160',
  }
  function svg(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, val)
    return node
  }
  function draw(figure, grants) {
    const id = figure.dataset.example
    const plot = svg('svg', { class: 'ct-picture', viewBox: '0 0 288 146', role: 'group', 'aria-labelledby': `${id}-title` })
    const defs = svg('defs', {})
    for (const kind of ['regular', 'to-b']) {
      const arrow = svg('marker', { id: `ct-${id}-${kind}`, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 8, markerHeight: 8, markerUnits: 'userSpaceOnUse', orient: 'auto' })
      arrow.append(svg('path', { d: 'M0.5 0.5 7.5 4 0.5 7.5Z', class: kind === 'to-b' ? 'ct-arrow-to-b' : 'ct-arrow' }))
      defs.append(arrow)
    }
    plot.append(defs)
    for (const { from, to } of grants) {
      const kind = to === 'b' ? 'to-b' : 'regular'
      plot.append(svg('path', { d: routes[`${from}:${to}`], class: `ct-edge ct-edge-${kind}`, 'marker-end': `url(#ct-${id}-${kind})`, 'aria-hidden': 'true' }))
    }
    for (const [node, [x, y, label]] of Object.entries(positions)) {
      const reports = grants.filter(g => g.from === node).map(g => names[g.to])
      const description = `${label}：${reports.length ? '可直接指挥 ' + reports.join('、') : '无直接下级'}`
      const g = svg('g', { class: 'ct-node', transform: `translate(${x} ${y})`, tabindex: 0, role: 'img', 'aria-label': description })
      const title = svg('title', {})
      title.textContent = description
      const text = svg('text', { x: 54, y: 24, 'text-anchor': 'middle' })
      text.textContent = label
      g.append(title, svg('rect', { width: 108, height: 38, rx: 9 }), text)
      plot.append(g)
    }
    figure.querySelector('.ct-map').append(plot)
  }

  const examples = Array.from(document.querySelectorAll('.ct-example'), figure => {
    const grants = Array.from(figure.querySelectorAll('.ct-grants li'), li => li.dataset)
    draw(figure, grants)
    const result = figure.querySelector('.ct-answer')
    result.setAttribute('aria-live', 'polite')
    return { grants, result }
  })
  const controls = document.querySelector('.ct-queries')
  const buttons = Array.from(controls.querySelectorAll('button'))
  function query(button) {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b === button))
    const { from, to } = button.dataset
    for (const { grants, result } of examples) {
      const direct = grants.some(g => g.from === from && g.to === to)
      const edge = `${names[from]} → ${names[to]}`
      const action = to === 'b' ? '要求 B 返工' : `向 ${names[to]} 下令`
      result.textContent = `${direct ? '有' : '没有'} ${edge}：${names[from]} ${direct ? '可以' : '不能'}直接${action}。`
    }
  }
  for (const button of buttons) button.addEventListener('click', () => query(button))
  query(buttons.find(b => b.getAttribute('aria-pressed') === 'true'))
  controls.hidden = false
})()
