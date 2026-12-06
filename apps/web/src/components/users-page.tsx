import { useForm, useSelector } from "@tanstack/react-form"
import { useQueries, useQuery } from "@tanstack/react-query"
import { ChevronRightIcon, PlusIcon } from "lucide-react"
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { describeTargets } from "@/lib/access"
import { cn } from "@/lib/utils"
import { errorMessage, ROLES, type AccessTarget, type Role, type User } from "@/lib/api"
import { newPasswordSchema, userFormSchema } from "@/lib/forms"
import {
  meQuery,
  profilesQuery,
  providersQuery,
  useCreateUser,
  useDeleteUser,
  useUpdateUser,
  usersQuery,
} from "@/lib/queries"
import { AccessPicker } from "./access-picker"
import { ConfirmDialog } from "./confirm-dialog"
import { describedBy, ErrorText, Field, visibleError } from "./field"
import { Notice } from "./notice"
import { Page, PageBody, PageHeader } from "./page"

export const ROLE_LABELS: Record<Role, string> = { admin: "Admin", member: "Member" }
/** Only the admin role needs saying; a member's access is the picker right below. */
const roleHint = (role: Role) => (role === "admin" ? "Manages MCPs, users and updates" : undefined)
const PASSWORD_HINT = "8 characters or more"

function CancelButton() {
  return (
    <DialogClose asChild>
      <Button type="button" variant="ghost">
        Cancel
      </Button>
    </DialogClose>
  )
}

/** Admin view of every account: role, what members may use, and their devices. */
export function UsersPage() {
  const users = useQuery(usersQuery)
  const me = useQuery(meQuery).data
  const providers = useQuery(providersQuery).data ?? []
  const profiles = useQueries({ queries: providers.map((p) => profilesQuery(p.id)) })
  const byProvider = new Map(providers.map((p, index) => [p.id, profiles[index]?.data ?? []]))
  // Undefined: closed; "new": the create form; a user: that user's edit form.
  const [editing, setEditing] = useState<User | "new">()
  // The control that opened the dialog gets focus back when it closes.
  const opener = useRef<HTMLElement | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const open = (next: User | "new", from: HTMLElement | null) => {
    opener.current = from
    setEditing(next)
  }

  return (
    <Page>
      <PageHeader
        crumbs={["Settings", "Users"]}
        actions={
          <Button ref={addButton} size="sm" onClick={(event) => open("new", event.currentTarget)}>
            <PlusIcon /> Add user
          </Button>
        }
      />
      {users.isPending ? (
        <Notice>Loading</Notice>
      ) : users.isError ? (
        <Notice error>{errorMessage(users.error)}</Notice>
      ) : (
        <PageBody>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-left">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="h-8 px-3.5 font-medium">
                    Name
                  </th>
                  <th scope="col" className="h-8 px-3.5 font-medium">
                    Email
                  </th>
                  <th scope="col" className="h-8 px-3.5 font-medium">
                    Role
                  </th>
                  <th scope="col" className="h-8 px-3.5 font-medium">
                    Can use
                  </th>
                  <th scope="col" className="h-8 px-3.5 text-right font-medium">
                    Devices
                  </th>
                  <th scope="col" className="w-8">
                    <span className="sr-only">Edit</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {users.data.map((user) => (
                  // The whole row opens the editor; the name stays the keyboard target.
                  <tr
                    key={user.id}
                    className="cursor-pointer hover:bg-muted"
                    onClick={(event) => open(user, event.currentTarget.querySelector("button"))}
                  >
                    <td className="h-10 px-3.5">
                      <button
                        type="button"
                        className="rounded-xs font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={`Edit ${user.name}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          open(user, event.currentTarget)
                        }}
                      >
                        {user.name}
                      </button>
                      {user.id === me?.id ? <span className="ml-2 text-xs text-muted-foreground">You</span> : null}
                    </td>
                    <td className="h-10 max-w-56 truncate px-3.5" title={user.email}>
                      {user.email}
                    </td>
                    <td className="h-10 px-3.5">{ROLE_LABELS[user.role]}</td>
                    <td
                      className={cn(
                        "max-w-72 px-3.5 py-2.5",
                        user.role === "member" && user.targets.length === 0 && "text-muted-foreground",
                      )}
                      title={describeTargets(user.role === "admin" ? "all" : user.targets, providers, byProvider)}
                    >
                      {describeTargets(user.role === "admin" ? "all" : user.targets, providers, byProvider)}
                    </td>
                    <td className="h-10 px-3.5 text-right tabular-nums">{user.devices}</td>
                    <td className="h-10 pr-3.5 text-muted-foreground">
                      <ChevronRightIcon aria-hidden className="size-3.5" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </PageBody>
      )}
      <Dialog open={editing !== undefined} onOpenChange={(open) => !open && setEditing(undefined)}>
        <DialogContent
          {...(editing === "new" ? { "aria-describedby": undefined } : {})}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            ;(opener.current?.isConnected ? opener.current : addButton.current)?.focus()
          }}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "Add user" : editing ? `Edit ${editing.name}` : ""}</DialogTitle>
            {editing && editing !== "new" ? <DialogDescription>{editing.email}</DialogDescription> : null}
          </DialogHeader>
          {editing === "new" ? (
            <NewUserForm onDone={() => setEditing(undefined)} />
          ) : editing ? (
            <EditUserForm
              key={editing.id}
              user={editing}
              self={editing.id === me?.id}
              onDone={() => setEditing(undefined)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </Page>
  )
}

function RoleSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string
  value: Role
  onChange: (role: Role) => void
  disabled?: boolean
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        const role = ROLES.find((r) => r === next)
        if (role) onChange(role)
      }}
    >
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="admin">Admin</SelectItem>
        <SelectItem value="member">Member</SelectItem>
      </SelectContent>
    </Select>
  )
}

/** A member's grants; admins reach everything, so the picker is replaced by a note. */
function Grants({
  role,
  value,
  onChange,
}: {
  role: Role
  value: AccessTarget[]
  onChange: (next: AccessTarget[]) => void
}) {
  return (
    <fieldset className="grid gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">Can use</legend>
      {role === "admin" ? (
        <p>Every MCP and profile.</p>
      ) : (
        <AccessPicker id="user-access" value={value} onChange={onChange} />
      )}
    </fieldset>
  )
}

function NewUserForm({ onDone }: { onDone: () => void }) {
  const create = useCreateUser()
  const [targets, setTargets] = useState<AccessTarget[]>([])
  const form = useForm({
    defaultValues: { name: "", email: "", password: "", role: "member" as Role },
    validators: { onChange: userFormSchema },
    onSubmit: async ({ value }) => {
      await create.mutateAsync({ ...value, name: value.name.trim(), targets: value.role === "member" ? targets : [] })
      onDone()
    },
  })
  const role = useSelector(form.store, (state) => state.values.role)
  const text = [
    { name: "name", label: "Name", type: "text", autoComplete: "off" },
    { name: "email", label: "Email", type: "email", autoComplete: "off" },
    { name: "password", label: "Password", type: "password", autoComplete: "new-password", hint: PASSWORD_HINT },
  ] as const

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        void form.handleSubmit().catch(() => undefined)
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {text.map((spec, index) => (
          <form.Field key={spec.name} name={spec.name}>
            {(field) => {
              const error = visibleError(field.state.meta)
              const id = `user-${spec.name}`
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
        <form.Field name="role">
          {(field) => (
            <Field id="user-role" label="Role" hint={roleHint(field.state.value)}>
              <RoleSelect id="user-role" value={field.state.value} onChange={field.handleChange} />
            </Field>
          )}
        </form.Field>
      </div>
      <Grants role={role} value={targets} onChange={setTargets} />
      {role === "member" && targets.length === 0 ? (
        <p className="text-xs text-muted-foreground">This member can use no MCP until you grant one.</p>
      ) : null}
      {create.error ? <ErrorText>{errorMessage(create.error)}</ErrorText> : null}
      <DialogFooter>
        <CancelButton />
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting ? "Adding" : "Add user"}
            </Button>
          )}
        </form.Subscribe>
      </DialogFooter>
    </form>
  )
}

/** Targets in a stable order, so a reordered selection does not count as a change. */
const sorted = (targets: readonly AccessTarget[]) =>
  [...targets].map((t) => `${t.providerId}/${t.profileId ?? ""}`).sort()

function EditUserForm({ user, self, onDone }: { user: User; self: boolean; onDone: () => void }) {
  const update = useUpdateUser()
  const remove = useDeleteUser()
  const [role, setRole] = useState<Role>(user.role)
  const [targets, setTargets] = useState<AccessTarget[]>(user.targets)
  // Hidden until asked for, so editing access never sets a password by accident.
  const [settingPassword, setSettingPassword] = useState(false)
  const [password, setPassword] = useState("")
  const passwordError = newPasswordSchema.safeParse(password).error?.issues[0]?.message
  const grantsChanged = role === "member" && JSON.stringify(sorted(targets)) !== JSON.stringify(sorted(user.targets))
  // Role and grant changes reconnect the user's devices; a password change does not.
  const reconnects = role !== user.role || grantsChanged
  const changed = reconnects || password !== ""

  const save = () => {
    if (passwordError) return
    update.mutate(
      {
        id: user.id,
        patch: {
          ...(role !== user.role ? { role } : {}),
          ...(grantsChanged || (role === "member" && role !== user.role) ? { targets } : {}),
          ...(password ? { password } : {}),
        },
      },
      { onSuccess: onDone },
    )
  }

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      {/* Locked while saving, so nothing typed now is lost when the dialog closes. */}
      <fieldset disabled={update.isPending} className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="edit-role" label="Role" hint={self ? "Another admin can change your role" : roleHint(role)}>
            <RoleSelect id="edit-role" value={role} onChange={setRole} disabled={self} />
          </Field>
          {settingPassword ? (
            <Field
              id="edit-password"
              label="New password"
              error={password ? passwordError : undefined}
              hint={PASSWORD_HINT}
            >
              <Input
                {...describedBy("edit-password", password ? passwordError : undefined, PASSWORD_HINT)}
                type="password"
                autoComplete="new-password"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
          ) : (
            <div className="grid content-start gap-1.5">
              <span className="text-sm leading-none font-medium">Password</span>
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="justify-self-start"
                onClick={() => setSettingPassword(true)}
              >
                Set new password
              </Button>
            </div>
          )}
        </div>
        <Grants role={role} value={targets} onChange={setTargets} />
        {reconnects && user.devices > 0 ? (
          <p className="text-xs text-muted-foreground">Saving reconnects their devices' open sessions.</p>
        ) : null}
      </fieldset>
      {update.error ? <ErrorText>{errorMessage(update.error)}</ErrorText> : null}
      <DialogFooter className="sm:justify-between">
        {self ? (
          <span />
        ) : (
          <ConfirmDialog
            trigger={
              <Button type="button" variant="ghost" className="text-destructive hover:text-destructive">
                Remove user
              </Button>
            }
            title={`Remove ${user.name}?`}
            description={
              user.devices === 0
                ? "They are signed out everywhere."
                : `They are signed out everywhere and their ${user.devices === 1 ? "device stops" : `${user.devices} devices stop`} working.`
            }
            confirmLabel="Remove user"
            pendingLabel="Removing"
            onConfirm={async () => {
              await remove.mutateAsync(user.id)
              onDone()
            }}
          />
        )}
        <div className="flex gap-2">
          <CancelButton />
          <Button type="submit" disabled={update.isPending || !changed || Boolean(password && passwordError)}>
            {update.isPending ? "Saving" : "Save"}
          </Button>
        </div>
      </DialogFooter>
    </form>
  )
}
