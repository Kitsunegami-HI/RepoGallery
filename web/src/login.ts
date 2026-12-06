// Login page (/login.html?next=…): username + password → signed session cookie (POST /api/login).
// With auth.signup on, visitors can also make their own account here (POST /api/signup, always a
// visitor) — /login.html?signup=1 opens that form directly (e.g. from a QR code on the screen).
import './styles.css'
import { fetchMe, safeNext } from './api'
import { h } from './ui/dom'

const root = document.getElementById('login')!
const params = new URLSearchParams(location.search)
const next = safeNext(params.get('next'))

void main()

function input(attrs: Record<string, string | number | boolean>): HTMLInputElement {
  return h('input', { class: 'login-input', required: true, ...attrs }) as HTMLInputElement
}

/** POST a form as JSON; on success go on to `next`, else show the server's message. */
function submitTo(form: HTMLFormElement, url: string, body: () => Record<string, string>, error: HTMLElement,
  button: HTMLButtonElement, onFail: () => void): void {
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    if (button.disabled) return
    button.disabled = true
    button.classList.add('busy')
    error.textContent = ''
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()) })
      if (res.ok) {
        location.replace(next)
        return
      }
      const data = await res.json().catch(() => ({})) as { error?: string }
      error.textContent = data.error ?? `うまくいきませんでした（${res.status}）`
      onFail()
    }
    catch {
      error.textContent = 'サーバーに接続できませんでした'
    }
    finally {
      button.disabled = false
      button.classList.remove('busy')
    }
  })
}

async function main(): Promise<void> {
  const me = await fetchMe().catch(() => null)
  if (me && !me.auth.enabled) { // no login configured
    location.replace(next)
    return
  }
  const site = me?.site ?? { title: 'RepoGallery', subtitle: '' }
  const ownerOnly = me?.auth.protect === 'owner'
  const canSignup = !!me?.auth.signup

  // ── log in ──
  const user = input({ type: 'text', name: 'username', autocomplete: 'username', spellcheck: 'false', autocapitalize: 'off' })
  const pass = input({ type: 'password', name: 'password', autocomplete: 'current-password' })
  const error = h('p', { class: 'login-error', role: 'alert' })
  const button = h('button', { class: 'enter-btn login-btn', type: 'submit' }, 'ログイン') as HTMLButtonElement
  const form = h('form', { class: 'login-form' },
    h('label', { class: 'login-label' }, h('span', { text: 'ユーザー名' }), user),
    h('label', { class: 'login-label' }, h('span', { text: 'パスワード' }), pass),
    error,
    button,
  )
  submitTo(form, '/api/login', () => ({ username: user.value.trim(), password: pass.value }), error, button, () => {
    pass.value = ''
    pass.focus()
  })

  // ── sign up (auth.signup) ──
  const sDisplay = input({ type: 'text', name: 'nickname', autocomplete: 'nickname', maxlength: 24, placeholder: '例：札幌 花子' })
  const sUser = input({ type: 'text', name: 'username', autocomplete: 'username', spellcheck: 'false', autocapitalize: 'off',
    maxlength: 32, pattern: '[A-Za-z0-9_.\\-]{1,32}', placeholder: '半角英数字（例：hanako）', title: '半角英数字と _ . - で 32 文字まで' })
  const sPass = input({ type: 'password', name: 'new-password', autocomplete: 'new-password', minlength: 8, placeholder: '8 文字以上' })
  const sError = h('p', { class: 'login-error', role: 'alert' })
  const sButton = h('button', { class: 'enter-btn login-btn', type: 'submit' }, '登録して入館する') as HTMLButtonElement
  const signupForm = h('form', { class: 'login-form' },
    h('label', { class: 'login-label' }, h('span', { text: 'お名前（招待状の宛名になります）' }), sDisplay),
    h('label', { class: 'login-label' }, h('span', { text: 'ユーザー名' }), sUser),
    h('label', { class: 'login-label' }, h('span', { text: 'パスワード' }), sPass),
    sError,
    sButton,
    h('p', { class: 'login-note', text: 'この展示会のための仮のアカウントです。会期が終わると削除します。' }),
  )
  submitTo(signupForm, '/api/signup',
    () => ({ display: sDisplay.value.trim(), username: sUser.value.trim(), password: sPass.value }), sError, sButton, () => {})

  // ── page ──
  const eyebrow = h('div', { class: 'splash-eyebrow' })
  const message = h('p', { class: 'login-message' })
  const toggle = h('button', { class: 'login-switch', type: 'button' })
  const show = (signup: boolean) => {
    form.hidden = signup
    signupForm.hidden = !signup
    eyebrow.textContent = signup ? 'REGISTER' : 'LOGIN'
    document.title = `${signup ? '来館登録' : 'ログイン'} — ${site.title}`
    message.textContent = signup
      ? 'はじめての方は、その場で来館登録ができます。'
      : ownerOnly ? '発表者用のページです。認証情報を入力してください。' : '認証情報を入力してください。'
    toggle.textContent = signup ? 'ログインはこちら' : 'はじめての方はこちら（来館登録）'
    ;(signup ? sDisplay : user).focus()
  }
  toggle.addEventListener('click', () => show(signupForm.hidden))

  root.appendChild(h('div', { class: 'splash login' },
    h('div', { class: 'splash-card login-card' },
      eyebrow,
      h('h1', { class: 'splash-title', text: site.title }),
      site.subtitle ? h('p', { class: 'splash-sub', text: site.subtitle }) : null,
      message,
      // signed in already, but this page needs another account (e.g. a visitor opening the console)
      me?.user ? h('p', { class: 'login-current' }, `ログイン中：${me.user.display || me.user.name}（${me.user.role === 'owner' ? '発表者' : '参観者'}）　`,
        me.user.role === 'owner' ? h('a', { href: next }, 'このまま続ける') : h('a', { href: '/' }, '展示を見る')) : null,
      form,
      signupForm,
      canSignup ? toggle : null,
      ownerOnly ? h('a', { class: 'login-visitor', href: '/' }, '訪問者として展示を見る →') : null,
    ),
  ))
  show(canSignup && params.get('signup') === '1')
}
