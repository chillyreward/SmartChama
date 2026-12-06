'use client'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { getSupabaseBrowser } from '@/lib/supabase-browser'
import SocialSignIn from '@/components/SocialSignIn'
import { AuthShell } from '@/components/auth/AuthShell'
import { PasswordInput } from '@/components/auth/PasswordInput'
import { Button, Field, Notice, inputClass } from '@/components/ui'

export default function LoginPage() {
  const supabase = getSupabaseBrowser()
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [info, setInfo] = useState('')
  const [attempts, setAttempts] = useState(0)
  const [lockedUntil, setLockedUntil] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // 'password' (default) or 'code': a 6-digit sign-in code sent by email
  const [mode, setMode] = useState<'password' | 'code' | 'reset'>('password')
  const [codeSent, setCodeSent] = useState(false)
  const [code, setCode] = useState('')

  // Errors handed back by /auth/callback (Google sign-in)
  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get('error')
    if (e === 'oauth') setError('Google sign-in didn\'t finish. Try again, or sign in with your email or phone below.')
  }, [])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()

    if (lockedUntil && Date.now() < lockedUntil) {
      const remaining = Math.ceil((lockedUntil - Date.now()) / 1000)
      setError(`Too many login attempts. Try again in ${remaining} seconds.`)
      return
    }

    setLoading(true)
    setError('')
    setInfo('')

    // One field takes either an email or a phone number. Phone sign-in goes via
    // the server, which looks up the account for that (verified) number.
    const identifier = email.trim()
    const usingPhone = !identifier.includes('@')
    let userId: string | null = null
    let authError: { message: string } | null = null

    if (usingPhone) {
      const res = await fetch('/api/auth/password-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_number: identifier, password })
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 429 || res.status === 400) {
        setError(data.error || 'Could not sign in.')
        setLoading(false)
        return
      }
      if (!res.ok) {
        authError = { message: res.status === 401 ? 'Invalid' : (data.error || 'Could not sign in.') }
      } else {
        const { data: sessionData, error: sessionError } = await supabase.auth.setSession({
          access_token: data.access_token,
          refresh_token: data.refresh_token
        })
        if (sessionError) authError = { message: sessionError.message }
        userId = sessionData.user?.id ?? null
      }
    } else {
      const { data: authData, error } = await supabase.auth.signInWithPassword({
        email: identifier,
        password
      })
      if (error) authError = error
      userId = authData.user?.id ?? null
      // Account exists but the email was never confirmed (activation emails used to go missing).
      // A sign-in code confirms the address and signs them in at the same time.
      if (error && /not confirmed/i.test(error.message)) {
        setLoading(false)
        setMode('code')
        if (await sendCode()) setInfo(`Your email hasn't been confirmed yet, so we sent a 6-digit code to ${identifier}. Type it below to confirm it and sign in.`)
        return
      }
    }

    if (authError || !userId) {
      const newAttempts = attempts + 1
      setAttempts(newAttempts)
      if (newAttempts >= 5) {
        setLockedUntil(Date.now() + 60000)
        setAttempts(0)
        setError('Too many failed login attempts. Account locked for 60 seconds.')
      } else {
        setError(
          authError?.message.includes('Invalid')
            ? `Incorrect ${usingPhone ? 'phone number' : 'email'} or password (${5 - newAttempts} attempts remaining).`
            : 'Could not sign in. Please try again.'
        )
      }
      setLoading(false)
      return
    }

    await goToGroup(userId)
  }

  // After any successful sign-in: open the right group, or onboarding if there isn't one
  async function goToGroup(userId: string) {
    const { data: memberships } = await supabase
      .from('chama_memberships')
      .select(`
        role, status, 
        chamas_v2!inner(id)
      `)
      .eq('profile_id', userId)
      .eq('status', 'active')

    if (!memberships?.length) {
      router.push('/onboarding')
      return
    }

    if (memberships.length > 1) {
      router.push('/select-group')
      return
    }

    const m = memberships[0]
    const cid = (m.chamas_v2 as any).id
    sessionStorage.setItem('active_chama_id', cid)
    localStorage.setItem('sc_last_chama_id', cid)
    document.cookie = `active_chama_id=${cid}; path=/; max-age=${60 * 60 * 24 * 30}`

    const isAdmin = ['admin', 'chairlady', 'treasurer', 'secretary'].includes(m.role)

    // Return people to the page they were sent away from, if it is on this site
    const back = new URLSearchParams(window.location.search).get('redirect')
    if (back && back.startsWith('/') && !back.startsWith('//') && !back.startsWith('/\\')) {
      router.push(back)
      return
    }
    router.push(isAdmin ? '/admin/dashboard' : '/dashboard')
  }

  async function sendCode(e?: React.FormEvent) {
    e?.preventDefault()
    const address = email.trim().toLowerCase()
    if (!address.includes('@')) { setError('Type the email address you joined with.'); return false }
    setLoading(true); setError(''); setInfo('')
    const { error: otpError } = await supabase.auth.signInWithOtp({ email: address, options: { shouldCreateUser: false } })
    setLoading(false)
    if (otpError) {
      const m = otpError.message.toLowerCase()
      setError(
        m.includes('signups not allowed') || m.includes('not found')
          ? 'There is no Akibora account with that email. Create one first, or sign in with your phone number.'
          : m.includes('rate') || m.includes('seconds')
            ? 'A code was sent a moment ago. Wait a minute, then ask for another.'
            : 'We could not send the code. Try again in a minute.'
      )
      return false
    }
    setCodeSent(true)
    setInfo(`We sent a 6-digit code to ${address}. It works for 10 minutes. Check spam if it isn't there.`)
    return true
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault()
    const token = code.replace(/\D/g, '')
    if (token.length < 6) { setError('Type the 6-digit code from the email.'); return }
    setLoading(true); setError('')
    const { data, error: vError } = await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token, type: 'email' })
    if (vError || !data.user) {
      setLoading(false)
      setError('That code is wrong or has expired. Check it, or send a new one.')
      return
    }
    await goToGroup(data.user.id)
  }

  // Forgot password: email a 6-digit code, then choose a new password on /reset-password
  async function handleForgotPassword() {
    setInfo('')
    if (!email.trim() || !email.includes('@')) {
      setError('Type your email address above first. Reset codes are sent by email. If you signed up with a phone number only, ask your group treasurer to help.')
      return
    }
    setLoading(true); setError('')
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: `${window.location.origin}/auth/callback?next=/reset-password` })
    setLoading(false)
    if (resetError) {
      setError(resetError.message.toLowerCase().includes('second')
        ? 'A code was sent a moment ago. Wait a minute, then ask for another.'
        : 'Could not send the reset code. Check the address and try again.')
      return
    }
    setMode('reset'); setCodeSent(true); setCode('')
    setInfo(`If ${email.trim()} has an account, a 6-digit code is on its way. Check your inbox and spam folder.`)
  }

  async function verifyResetCode(e: React.FormEvent) {
    e.preventDefault()
    const token = code.replace(/\D/g, '')
    if (token.length < 6) { setError('Type the 6-digit code from the email.'); return }
    setLoading(true); setError('')
    const { error: vError } = await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token, type: 'recovery' })
    if (vError) {
      setLoading(false)
      setError('That code is wrong or has expired. Check it, or send a new one.')
      return
    }
    router.push('/reset-password')
  }


  return (
    <AuthShell
      art="/images/art/auth-welcome.webp"
      title="Welcome back"
      subtitle="Sign in with the phone number or email you joined with."
      footer={
        <>
          New to Akibora?{' '}
          <Link href="/signup" className="font-semibold text-brand underline-offset-4 hover:underline">
            Create an account
          </Link>
        </>
      }
    >
      {error && <Notice tone="danger" className="mb-5">{error}</Notice>}
      {info && <Notice tone="ok" className="mb-5">{info}</Notice>}

      {mode !== 'reset' && <div className="grid grid-cols-2 gap-1 p-1 rounded-full bg-raised mb-6" role="tablist" aria-label="How to sign in">
        {([['password', 'Password'], ['code', 'Email me a code']] as const).map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => { setMode(m); setError(''); setInfo(''); setCodeSent(false); setCode('') }}
            className={`h-10 rounded-full text-[14px] font-semibold transition-colors ${mode === m ? 'bg-surface text-ink shadow-sm' : 'text-ink-2 hover:text-ink'}`}
          >
            {label}
          </button>
        ))}
      </div>}

      {mode === 'reset' ? (
        <form onSubmit={verifyResetCode} className="space-y-5">
          <p className="text-[15px] text-ink-2">Type the code we emailed to <strong className="text-ink">{email.trim()}</strong>. Then you can choose a new password.</p>
          <Field label="6-digit code">
            <input
              type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
              value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456" required
              className={`${inputClass} font-money text-[24px] tracking-[0.4em] text-center`}
            />
          </Field>
          <Button type="submit" size="lg" disabled={loading || code.length < 6} className="w-full">{loading ? 'Checking…' : 'Continue'}</Button>
          <div className="flex justify-between gap-3 text-[14px]">
            <button type="button" onClick={() => { setMode('password'); setCode(''); setInfo(''); setError('') }} className="text-ink-2 hover:text-ink underline-offset-4 hover:underline">Back to sign in</button>
            <button type="button" onClick={handleForgotPassword} disabled={loading} className="font-medium text-brand underline-offset-4 hover:underline">Send a new code</button>
          </div>
        </form>
      ) : mode === 'password' ? (
      <form onSubmit={handleLogin} className="space-y-5">
        <Field label="Phone number or email">
          <input
            type="text"
            inputMode="email"
            autoComplete="username"
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="0712 345 678 or you@example.com"
            required
            className={inputClass}
          />
        </Field>

        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <label htmlFor="password" className="text-[14px] font-medium">Password</label>
            <button type="button" onClick={handleForgotPassword} className="text-[14px] font-medium text-brand hover:underline underline-offset-4">
              Forgot it?
            </button>
          </div>
          <PasswordInput
            id="password"
            autoComplete="current-password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
          />
        </div>

        <Button type="submit" size="lg" disabled={loading} className="w-full">
          {loading ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
      ) : !codeSent ? (
        <form onSubmit={sendCode} className="space-y-5">
          <Field label="Email" hint="We'll email you a 6-digit code. No password needed.">
            <input type="email" inputMode="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" required className={inputClass} />
          </Field>
          <Button type="submit" size="lg" disabled={loading} className="w-full">{loading ? 'Sending…' : 'Send me a code'}</Button>
        </form>
      ) : (
        <form onSubmit={verifyCode} className="space-y-5">
          <Field label="6-digit code">
            <input
              type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
              value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456" required
              className={`${inputClass} font-money text-[24px] tracking-[0.4em] text-center`}
            />
          </Field>
          <Button type="submit" size="lg" disabled={loading || code.length < 6} className="w-full">{loading ? 'Checking…' : 'Sign in'}</Button>
          <div className="flex justify-between gap-3 text-[14px]">
            <button type="button" onClick={() => { setCodeSent(false); setCode(''); setInfo('') }} className="text-ink-2 hover:text-ink underline-offset-4 hover:underline">Use a different email</button>
            <button type="button" onClick={() => sendCode()} disabled={loading} className="font-medium text-brand underline-offset-4 hover:underline">Send a new code</button>
          </div>
        </form>
      )}

      <div className="mt-5">
        <SocialSignIn next="/select-group" disabled={loading} />
      </div>

      <p className="mt-6 text-[14px] text-ink-3">
        Running a group?{' '}
        <Link href="/admin/login" className="text-ink-2 font-medium underline underline-offset-4 hover:text-ink">Officials sign in here</Link>
      </p>
    </AuthShell>
  )
}
