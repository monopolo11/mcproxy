import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { userReach } from "@/lib/access"
import type { DeviceAccess } from "@/lib/api"
import { meQuery } from "@/lib/queries"
import { AccessPicker } from "./access-picker"

/**
 * Whether a device follows its owner's access or only chosen MCPs and
 * profiles. Switching modes keeps the chosen targets for switching back.
 */
export function DeviceAccessField({
  id,
  value,
  onChange,
}: {
  id: string
  value: DeviceAccess
  onChange: (next: DeviceAccess) => void
}) {
  const me = useQuery(meQuery).data
  // The last chosen targets, restored when switching back to rules.
  const [remembered, setRemembered] = useState(value.mode === "rules" ? value.targets : [])
  return (
    <div className="grid gap-3">
      <RadioGroup
        aria-label="Device access"
        value={value.mode}
        onValueChange={(mode) => onChange(mode === "rules" ? { mode, targets: remembered } : { mode: "owner" })}
      >
        <div className="flex items-center gap-2.5">
          <RadioGroupItem id={`${id}-owner`} value="owner" />
          <Label htmlFor={`${id}-owner`} className="font-normal">
            {me?.role === "admin" ? "Every MCP, including new ones" : "Everything you can use, as your access changes"}
          </Label>
        </div>
        <div className="flex items-center gap-2.5">
          <RadioGroupItem id={`${id}-rules`} value="rules" />
          <Label htmlFor={`${id}-rules`} className="font-normal">
            Selected MCPs and profiles
          </Label>
        </div>
      </RadioGroup>
      {value.mode === "rules" ? (
        <AccessPicker
          id={id}
          value={value.mode === "rules" ? value.targets : remembered}
          onChange={(next) => {
            setRemembered(next)
            onChange({ mode: "rules", targets: next })
          }}
          limit={me ? userReach(me) : undefined}
        />
      ) : null}
    </div>
  )
}
