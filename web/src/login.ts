// Login page (/login.html?next=…): username + password → signed session cookie (POST /api/login).
import './styles.css'
import { fetchMe, safeNext } from './api'
import { h } from './ui/dom'

const root = document.getElementById('login')!
const next = safeNext(new URLSearchParams(location.search).get('next'))

void main()

async function main(): Promise<void> {
  const me = await fetchMe().catch(() => null)
  if (me && !me.auth.enabled) { // no login configured
    location.replace(next)
    return
  }
  const site = me?.site ?? { title: 'RepoGallery', subtitle: '' }
  document.title = `ログイン — ${site.title}`
  const ownerOnly = me?.auth.protect === 'owner'

  const user = h('input', { class: 'login-input', type: 'text', name: 'username', autocomplete: 'username', required: true, spellcheck: 'false', autocapitalize: 'off' }) as HTMLInputElement
  const pass = h('input', { class: 'login-input', type: 'password', name: 'password', autocomplete: 'current-password', required: true }) as HTMLInputElement
  const error = h('p', { class: 'login-error', role: 'alert' })
  const button = h('button', { class: 'enter-btn login-btn', type: 'submit' }, 'ログイン') as HTMLButtonElement
  const form = h('form', { class: 'login-form' },
    h('label', { class: 'login-label' }, h('span', { text: 'ユーザー名' }), user),
    h('label', { class: 'login-label' }, h('span', { text: 'パスワード' }), pass),
    error,
    button,
  )
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    if (button.disabled) return
    button.disabled = true
    button.classList.add('busy')
    error.textContent = ''
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user.value.trim(), password: pass.value }),
      })
      if (res.ok) {
        location.replace(next)
        return
      }
      const body = await res.json().catch(() => ({})) as { error?: string }
      error.textContent = body.error ?? `ログインできませんでした（${res.status}）`
      pass.value = ''
      pass.focus()
    }
    catch {
      error.textContent = 'サーバーに接続できませんでした'
    }
    finally {
      button.disabled = false
      button.classList.remove('busy')
    }
  })

  root.appendChild(h('div', { class: 'splash login' },
    h('div', { class: 'splash-card login-card' },
      h('div', { class: 'splash-eyebrow', text: 'LOGIN' }),
      h('h1', { class: 'splash-title', text: site.title }),
      site.subtitle ? h('p', { class: 'splash-sub', text: site.subtitle }) : null,
      h('p', { class: 'login-message', text: ownerOnly ? '発表者用のページです。認証情報を入力してください。' : '認証情報を入力してください。' }),
      // signed in already, but this page needs another account (e.g. a visitor opening the console)
      me?.user ? h('p', { class: 'login-current' }, `ログイン中：${me.user.display || me.user.name}（${me.user.role === 'owner' ? '発表者' : '参観者'}）　`,
        me.user.role === 'owner' ? h('a', { href: next }, 'このまま続ける') : h('a', { href: '/' }, '展示を見る')) : null,
      form,
      ownerOnly ? h('a', { class: 'login-visitor', href: '/' }, '訪問者として展示を見る →') : null,
    ),
  ))
  user.focus()
}
