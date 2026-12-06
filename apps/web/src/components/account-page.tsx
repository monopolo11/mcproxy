import { useForm } from "@tanstack/react-form"
import { useEffect } from "react"
import { useQuery } from "@tanstack/react-query"
import { LogOutIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError, errorMessage } from "@/lib/api"
import { passwordFormSchema } from "@/lib/forms"
import { meQuery, useChangePassword, useSignOut } from "@/lib/queries"
import { describedBy, ErrorText, visibleError } from "./field"
import { Page, PageBody, PageHeader, Row, Rows, Section } from "./page"
import { ROLE_LABELS } from "./users-page"

/** The signed-in account: who it is, its password, and signing out. */
export function AccountPage() {
  const me = useQuery(meQuery).data
  const signOut = useSignOut()
  return (
    <Page>
      <PageHeader
        crumbs={["Settings", "Account"]}
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={signOut.isPending}
            onClick={() => signOut.mutate(undefined, { onError: (error) => toast.error(errorMessage(error)) })}
          >
            <LogOutIcon /> Sign out
          </Button>
        }
      />
      <PageBody>
        <Section title="Account">
          <Rows>
            <Row label="Name">{me?.name}</Row>
            <Row label="Email">{me?.email}</Row>
            <Row label="Role">{me ? ROLE_LABELS[me.role] : null}</Row>
          </Rows>
        </Section>
        <PasswordSection />
      </PageBody>
    </Page>
  )
}

const wrongCurrent = (error: unknown) => error instanceof ApiError && error.code === "invalid_password"

function PasswordSection() {
  const change = useChangePassword()
  const form = useForm({
    defaultValues: { current: "", next: "" },
    validators: { onSubmit: passwordFormSchema },
    onSubmit: async ({ value, formApi }) => {
      await change.mutateAsync(value)
      change.reset()
      formApi.reset()
      toast.success("Password changed")
    },
  })
  // Once the rejected-password error is rendered and linked, focus the field so it is announced.
  const rejected = wrongCurrent(change.error)
  useEffect(() => {
    if (!rejected) return
    const current = document.querySelector<HTMLInputElement>("#password-current")
    current?.focus()
    current?.select()
  }, [rejected])
  const fields = [
    { name: "current", label: "Current password", autoComplete: "current-password", hint: undefined },
    { name: "next", label: "New password", autoComplete: "new-password", hint: "8 characters or more" },
  ] as const
  return (
    <Section title="Password">
      <form
        noValidate
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit().catch(() => undefined)
        }}
      >
        <Rows>
          {fields.map((spec) => (
            <form.Field key={spec.name} name={spec.name}>
              {(field) => {
                // A rejected current password belongs under that field.
                const error =
                  visibleError(field.state.meta) ??
                  (spec.name === "current" && wrongCurrent(change.error) ? errorMessage(change.error) : undefined)
                const id = `password-${spec.name}`
                const message = error ?? spec.hint
                return (
                  <Row label={<label htmlFor={id}>{spec.label}</label>}>
                    <div className="grid w-full max-w-sm gap-1">
                      <Input
                        {...describedBy(id, error, spec.hint)}
                        type="password"
                        autoComplete={spec.autoComplete}
                        value={field.state.value}
                        onBlur={field.handleBlur}
                        onChange={(event) => {
                          change.reset()
                          field.handleChange(event.target.value)
                        }}
                      />
                      {message ? (
                        <p
                          id={`${id}-${error ? "error" : "hint"}`}
                          className={error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
                        >
                          {message}
                        </p>
                      ) : null}
                    </div>
                  </Row>
                )
              }}
            </form.Field>
          ))}
        </Rows>
        {change.error && !wrongCurrent(change.error) ? <ErrorText>{errorMessage(change.error)}</ErrorText> : null}
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(submitting) => (
            <Button type="submit" size="sm" className="justify-self-start" disabled={submitting}>
              {submitting ? "Changing" : "Change password"}
            </Button>
          )}
        </form.Subscribe>
      </form>
    </Section>
  )
}
