import { useForm } from "@tanstack/react-form"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { errorMessage, type SetupState } from "@/lib/api"
import { setupFormSchema, signInFormSchema } from "@/lib/forms"
import { useCreateOwner, useSignIn } from "@/lib/queries"
import { CopyButton } from "./copy-button"
import { describedBy, ErrorText, Field, visibleError } from "./field"

/** Column at a fixed top offset, so a message appearing never shifts the form. */
export function AuthLayout({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-full justify-center px-4 pt-[18vh] pb-4">
      <div className="grid w-full max-w-sm content-start gap-6">
        <div className="flex items-center gap-2.5">
          <img src="/favicon.svg" alt="" className="size-7 rounded-md" />
          <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        </div>
        {children}
      </div>
    </main>
  )
}

/** Email and password for an existing account. */
export function SignInScreen() {
  const signIn = useSignIn()
  const form = useForm({
    defaultValues: { email: "", password: "" },
    validators: { onSubmit: signInFormSchema },
    onSubmit: async ({ value }) => {
      try {
        await signIn.mutateAsync(value)
      } catch (error) {
        // Ready to retype: the email is usually right.
        const password = document.querySelector<HTMLInputElement>("#sign-in-password")
        password?.focus()
        password?.select()
        throw error
      }
    },
  })
  return (
    <AuthLayout title="Sign in to mcproxy">
      <form
        noValidate
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          // An invalid field gets focus so its message is read and ready to fix.
          void form
            .handleSubmit()
            .then(() =>
              requestAnimationFrame(() => document.querySelector<HTMLElement>('main [aria-invalid="true"]')?.focus()),
            )
            .catch(() => undefined)
        }}
      >
        <form.Field name="email">
          {(field) => {
            const error = visibleError(field.state.meta)
            return (
              <Field id="sign-in-email" label="Email" error={error}>
                <Input
                  {...describedBy("sign-in-email", error)}
                  type="email"
                  autoComplete="username"
                  autoFocus
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => {
                    signIn.reset()
                    field.handleChange(event.target.value)
                  }}
                />
              </Field>
            )
          }}
        </form.Field>
        <form.Field name="password">
          {(field) => {
            const error = visibleError(field.state.meta)
            return (
              <Field id="sign-in-password" label="Password" error={error}>
                <Input
                  {...describedBy("sign-in-password", error)}
                  type="password"
                  autoComplete="current-password"
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => {
                    signIn.reset()
                    field.handleChange(event.target.value)
                  }}
                />
              </Field>
            )
          }}
        </form.Field>
        {signIn.error ? <ErrorText>{errorMessage(signIn.error)}</ErrorText> : null}
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(submitting) => (
            <Button type="submit" size="lg" disabled={submitting}>
              {submitting ? "Signing in" : "Sign in"}
            </Button>
          )}
        </form.Subscribe>
      </form>
      <p className="text-muted-foreground">Ask an admin for an account or a new password.</p>
    </AuthLayout>
  )
}

/**
 * First run: the owner account, an admin. Only the daemon's own loopback
 * origin may create it; other origins point there.
 */
export function SetupScreen({ state }: { state: SetupState }) {
  if (!state.local) {
    const url = new URL(state.localUrl)
    const port = url.port || (url.protocol === "https:" ? "443" : "80")
    const tunnel = `ssh -L ${port}:127.0.0.1:${port} daemon-host`
    return (
      <AuthLayout title="Set up mcproxy">
        <p>The first account is created from the daemon's own address. This page moves on to sign-in once it exists.</p>
        <ol className="grid gap-4">
          <li className="grid gap-1.5">
            <span className="font-medium">On the machine running mcproxy, open</span>
            <Copyable value={state.localUrl} label="Copy local address" />
          </li>
          <li className="grid gap-1.5">
            <span className="font-medium">From another machine, first run</span>
            <Copyable value={tunnel} label="Copy SSH command" />
            <span className="text-xs text-muted-foreground">
              Replace daemon-host with its SSH host, then open the address above.
            </span>
          </li>
        </ol>
      </AuthLayout>
    )
  }

  return <OwnerForm />
}

function OwnerForm() {
  const create = useCreateOwner()
  const form = useForm({
    defaultValues: { name: "", email: "", password: "" },
    validators: { onChange: setupFormSchema },
    onSubmit: ({ value }) => create.mutateAsync({ ...value, name: value.name.trim() }),
  })
  const fields = [
    { name: "name", label: "Name", type: "text", autoComplete: "name" },
    { name: "email", label: "Email", type: "email", autoComplete: "username" },
    {
      name: "password",
      label: "Password",
      type: "password",
      autoComplete: "new-password",
      hint: "8 characters or more",
    },
  ] as const
  return (
    <AuthLayout title="Create the owner account">
      <p>Administers this daemon: its MCPs, users and access.</p>
      <form
        noValidate
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit().catch(() => undefined)
        }}
      >
        {fields.map((spec, index) => (
          <form.Field key={spec.name} name={spec.name}>
            {(field) => {
              const error = visibleError(field.state.meta)
              const id = `owner-${spec.name}`
              const hint = "hint" in spec ? spec.hint : undefined
              return (
                <Field id={id} label={spec.label} error={error} hint={hint}>
                  <Input
                    {...describedBy(id, error, hint)}
                    type={spec.type}
                    autoComplete={spec.autoComplete}
                    autoFocus={index === 0}
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(event) => {
                      create.reset()
                      field.handleChange(event.target.value)
                    }}
                  />
                </Field>
              )
            }}
          </form.Field>
        ))}
        {create.error ? <ErrorText>{errorMessage(create.error)}</ErrorText> : null}
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(submitting) => (
            <Button type="submit" size="lg" disabled={submitting}>
              {submitting ? "Creating" : "Create account"}
            </Button>
          )}
        </form.Subscribe>
      </form>
    </AuthLayout>
  )
}

/** Copyable text, such as an address or a command; wraps and stays selectable if copying fails. */
function Copyable({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex min-h-9 items-center gap-1 rounded-md border bg-field py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere] select-all">{value}</code>
      <CopyButton value={value} label={label} />
    </div>
  )
}
