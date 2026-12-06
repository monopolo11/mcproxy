import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { deviceReach, userReach, type Reach } from "@/lib/access"
import { errorMessage } from "@/lib/api"
import { devicesQuery, meQuery } from "@/lib/queries"
import { DeviceDialog } from "./device-dialog"

/**
 * Where a member's token comes from: endpoint tokens are admin-only, so this
 * names their devices that `opens` this endpoint, or offers a new one. Links
 * carry `endpoint` (an endpoint key, see `reachableEndpoints`) so the device
 * page preselects this endpoint's client command.
 */
export function DeviceTokenHint({ opens, endpoint }: { opens: (reach: Reach) => boolean; endpoint: string }) {
  const me = useQuery(meQuery).data
  const query = useQuery(devicesQuery)
  const devices = query.data ?? []
  const able = me ? devices.filter((device) => opens(deviceReach(userReach(me), device))) : []
  const create = (
    <DeviceDialog
      mode={{ kind: "create" }}
      endpoint={endpoint}
      trigger={
        <Button variant="outline" size="xs">
          <PlusIcon /> Add device
        </Button>
      }
    />
  )
  if (query.isError)
    return (
      <>
        <span className="text-destructive">{errorMessage(query.error)}</span>
        <Button variant="outline" size="xs" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </>
    )
  if (query.isPending || !me) return <span className="text-muted-foreground">Loading</span>
  if (able.length === 0)
    return (
      <>
        <span>None of your devices can use this yet.</span>
        {create}
      </>
    )
  return (
    <>
      <span>Use the token of</span>
      {able.map((device, index) => (
        <span key={device.id}>
          <Link
            to="/devices/$deviceId"
            params={{ deviceId: device.id }}
            search={{ endpoint }}
            className="text-link underline-offset-4 hover:underline"
          >
            {device.name}
          </Link>
          {index < able.length - 1 ? "," : null}
        </span>
      ))}
    </>
  )
}
