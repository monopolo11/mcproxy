import { useForm } from "@tanstack/react-form"
import { useNavigate } from "@tanstack/react-router"
import { useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { reachesNothing } from "@/lib/access"
import { Input } from "@/components/ui/input"
import { errorMessage, type Device, type DeviceAccess } from "@/lib/api"
import { deviceFormSchema } from "@/lib/forms"
import { useCreateDevice, useUpdateDevice } from "@/lib/queries"
import { DeviceAccessField } from "./device-access"
import { describedBy, ErrorText, Field, visibleError } from "./field"

type Mode = { kind: "create" } | { kind: "rename"; device: Device }

/**
 * Create a device (name and access), then open it to copy its token; or
 * rename one. Access of an existing device is edited on its page.
 */
/** `endpoint`, an endpoint key, is preselected on the new device's page when it opens it. */
export function DeviceDialog({ mode, trigger, endpoint }: { mode: Mode; trigger: ReactNode; endpoint?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent aria-describedby={undefined} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{mode.kind === "create" ? "New device" : `Rename ${mode.device.name}`}</DialogTitle>
        </DialogHeader>
        {open ? <DeviceForm mode={mode} endpoint={endpoint} onDone={() => setOpen(false)} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function DeviceForm({ mode, endpoint, onDone }: { mode: Mode; endpoint?: string; onDone: () => void }) {
  const create = useCreateDevice()
  const update = useUpdateDevice()
  const navigate = useNavigate()
  const [access, setAccess] = useState<DeviceAccess>({ mode: "owner" })
  const form = useForm({
    defaultValues: { name: mode.kind === "rename" ? mode.device.name : "" },
    validators: { onChange: deviceFormSchema },
    onSubmit: async ({ value }) => {
      const name = value.name.trim()
      if (mode.kind === "rename") {
        await update.mutateAsync({ id: mode.device.id, patch: { name } })
        onDone()
        return
      }
      const { device } = await create.mutateAsync({ name, access })
      create.reset()
      onDone()
      await navigate({
        to: "/devices/$deviceId",
        params: { deviceId: device.id },
        search: endpoint ? { endpoint } : {},
      })
    },
  })
  const error = create.error ?? update.error

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        void form.handleSubmit().catch(() => undefined)
      }}
    >
      <form.Field name="name">
        {(field) => {
          const error = visibleError(field.state.meta)
          return (
            <Field id="device-name" label="Name" error={error}>
              <Input
                {...describedBy("device-name", error)}
                autoFocus
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
                placeholder="Work laptop"
              />
            </Field>
          )
        }}
      </form.Field>
      {mode.kind === "create" ? (
        <fieldset className="grid gap-2">
          <legend className="mb-1.5 text-sm font-medium">Can use</legend>
          {reachesNothing(access) ? (
            <p id="new-device-access-empty" className="text-xs text-muted-foreground">
              Choose at least one MCP or profile.
            </p>
          ) : null}
          <DeviceAccessField id="new-device-access" value={access} onChange={setAccess} />
        </fieldset>
      ) : null}
      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="ghost">
            Cancel
          </Button>
        </DialogClose>
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting || (mode.kind === "create" && reachesNothing(access))}>
              {mode.kind === "create" ? (submitting ? "Creating" : "Create device") : submitting ? "Saving" : "Save"}
            </Button>
          )}
        </form.Subscribe>
      </DialogFooter>
    </form>
  )
}
