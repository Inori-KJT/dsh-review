// DSH web client modules run inside the host's browser module loader.
window.__ModuleLoader__.load({
  id: 'dsh-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const id = 'dsh-review'
    const ns = 'dshReviewPanel'
    const dictionaries = {
      zh: { panel: '代码评审', open: '打开人工评审面板', port: '本地面板端口',
        hint: '通过 SSH 访问时，请先转发评审服务端口，并填入转发后的本地端口。面板将在新标签页单独验证操作员身份。' },
      en: { panel: 'Code review', open: 'Open operator panel', port: 'Local panel port',
        hint: 'For SSH, forward the review service port and enter the local port here. The panel opens in a new tab with separate operator authentication.' },
    }
    function Launcher({ t }) {
      const [port, setPort] = React.useState(() => {
        try { return sessionStorage.getItem('dsh-review:forwarded-port') || '3087' } catch { return '3087' }
      })
      const valid = /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535
      return h('section', { style: { padding: '24px', maxWidth: '42rem' } },
        h('h2', null, t('panel')), h('p', null, t('hint')),
        h('label', null, t('port'), ' ', h('input', { type: 'number', min: 1, max: 65535,
          value: port, onChange: event => setPort(event.target.value) })),
        h('p', null, valid && h('a', { href: 'http://127.0.0.1:' + port + '/review/ui', target: '_blank',
          rel: 'noopener noreferrer', onClick: () => {
            try { sessionStorage.setItem('dsh-review:forwarded-port', port) } catch {}
          } }, t('open'))))
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, dictionaries))
        const t = ctx.locale.bind(ns)
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id, locale: ns,
          inject: () => ({}) }, Launcher))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist',
          id, order: 11, label: () => t('panel'), locale: ns }, () => h('span', { 'aria-hidden': true }, '✓')))
      },
    }
  },
})
