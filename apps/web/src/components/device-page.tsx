import { useQueries, useQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { PencilIcon, Trash2Icon } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { deviceReach, reachableEndpoints, reachesNothing, userReach, type Endpoint } from "@/lib/access"
import { absoluteEndpoint, errorMessage, type Device, type DeviceAccess } from "@/lib/api"
import { cn } from "@/lib/utils"
import {
  devicesQuery,
  meQuery,
  profilesQuery,
  providersQuery,
  toolkitsQuery,
  useDeleteDevice,
  useUpdateDevice,
} from "@/lib/queries"
import { AccessTokenField, useAccessToken } from "./access-token"
import { ClientCommands } from "./client-commands"
import { ConfirmDialog } from "./confirm-dialog"
import { CopyButton } from "./copy-button"
import { DeviceAccessField } from "./device-access"
import { DeviceDialog } from "./device-dialog"
import { ErrorText } from "./field"
import { Notice } from "./notice"
import { ListGroup, Page, PageBody, PageHeader, Row, Rows, Section } from "./page"

/** One device: its token, what it may use, and the endpoints that opens. */
export function DevicePage({ deviceId, endpoint }: { deviceId: string; endpoint?: string }) {
  const devices = useQuery(devicesQuery)
  const device = devices.data?.find((item) => item.id === deviceId)
  if (devices.isPending) return <Notice>Loading</Notice>
  if (devices.isError) return <Notice error>{errorMessage(devices.error)}</Notice>
  if (!device) {
    return (
      <Notice>
        Device not found.{" "}
        <Link to="/" className="underline underline-offset-4">
          Back
        </Link>
      </Notice>
    )
  }
  return <DeviceDetail key={device.id} device={device} preselect={endpoint} />
}

const KIND_LABELS: Record<Endpoint["kind"], string> = { profile: "Profile", root: "Root", toolkit: "Toolkit" }

function DeviceDetail({ device, preselect }: { device: Device; preselect?: string }) {
  const navigate = useNavigate()
  const remove = useDeleteDevice()
  const owner = { kind: "device", id: device.id, name: device.name } as const
  const token = useAccessToken(owner)
  const { endpoints, pending, error, retry } = useEndpoints(device)
  // Linked here for an endpoint this device's saved access does not open.
  const unreachable = preselect !== undefined && !pending && !error && !endpoints.some((e) => e.key === preselect)
  const [picked, setPicked] = useState(preselect)
  const [linked, setLinked] = useState(preselect)
  if (linked !== preselect) {
    setLinked(preselect)
    setPicked(preselect)
  }
  // An out-of-reach link waits for an explicit pick rather than showing another endpoint's command.
  const chosen =
    endpoints.find((e) => e.key === picked) ?? (picked === preselect && preselect ? undefined : endpoints[0])
  const [draft, setDraft] = useState<DeviceAccess>(device.access)
  const dirty = accessKey(draft) !== accessKey(device.access)

  return (
    <Page>
      <PageHeader
        crumbs={["Devices", device.name]}
        actions={
          <>
            <DeviceDialog
              mode={{ kind: "rename", device }}
              trigger={
                <Button variant="outline" size="sm">
                  <PencilIcon /> Rename
                </Button>
              }
            />
            <ConfirmDialog
              trigger={
                <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive">
                  <Trash2Icon /> Delete
                </Button>
              }
              title={`Delete ${device.name}?`}
              description="Its token stops working on every endpoint and its open sessions close."
              confirmLabel="Delete device"
              pendingLabel="Deleting"
              onConfirm={async () => {
                await remove.mutateAsync(device.id)
                await navigate({ to: "/" })
              }}
            />
          </>
        }
      />
      <PageBody>
        <Section title="Token">
          <Rows>
            <Row label="Access token">
              <AccessTokenField owner={owner} token={token} />
            </Row>
            <Row label="Token issued">
              <time dateTime={device.tokenIssuedAt}>
                {new Date(device.tokenIssuedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
              </time>
            </Row>
          </Rows>
        </Section>

        <AccessSection device={device} draft={draft} setDraft={setDraft} dirty={dirty} />

        <Section title={pending || error ? "Endpoints" : `Endpoints (${endpoints.length})`}>
          {unreachable ? (
            <p role="status">This device cannot use the endpoint you came from. Add it under Can use, then save.</p>
          ) : null}
          {dirty ? <p className="text-xs text-muted-foreground">Shows saved access until you save.</p> : null}
          {pending ? (
            <p className="text-muted-foreground">Loading</p>
          ) : error ? (
            <div className="flex items-center gap-2">
              <ErrorText>{errorMessage(error)}</ErrorText>
              <Button variant="outline" size="xs" onClick={retry}>
                Retry
              </Button>
            </div>
          ) : endpoints.length === 0 ? (
            <p className="rounded-lg border px-3.5 py-3 text-muted-foreground">
              This device can use no endpoint yet. Choose MCPs or profiles above.
            </p>
          ) : (
            <ListGroup>
              {endpoints.map((endpoint) => {
                const url = absoluteEndpoint(endpoint.endpoint)
                const selected = endpoint.key === chosen?.key
                return (
                  // The whole row picks the endpoint for the client commands below; copy stays separate.
                  <li
                    key={endpoint.key}
                    className={cn(
                      "flex h-10 cursor-pointer items-center gap-3 px-3.5",
                      selected ? "bg-muted" : "hover:bg-muted/60",
                    )}
                    onClick={() => setPicked(endpoint.key)}
                  >
                    <span className="w-14 shrink-0 text-xs text-muted-foreground">{KIND_LABELS[endpoint.kind]}</span>
                    <button
                      type="button"
                      aria-pressed={selected}
                      className="min-w-0 flex-1 truncate rounded-xs text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {endpoint.label}
                      {endpoint.detail ? (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">{endpoint.detail}</span>
                      ) : null}
                    </button>
                    <code
                      className="hidden max-w-80 truncate font-mono text-[11px] text-muted-foreground md:block"
                      title={url}
                    >
                      {url}
                    </code>
                    <span onClick={(event) => event.stopPropagation()}>
                      <CopyButton value={url} label={`Copy ${endpoint.label} endpoint`} />
                    </span>
                  </li>
                )
              })}
            </ListGroup>
          )}
        </Section>

        {chosen ? (
          <ClientCommands
            name={chosen.name}
            endpoint={absoluteEndpoint(chosen.endpoint)}
            token={token}
            picker={
              <Select value={chosen.key} onValueChange={setPicked}>
                <SelectTrigger aria-label="Endpoint" size="sm" className="justify-self-start">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {endpoints.map((endpoint) => (
                    <SelectItem key={endpoint.key} value={endpoint.key}>
                      {KIND_LABELS[endpoint.kind]}: {endpoint.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        ) : null}
      </PageBody>
    </Page>
  )
}

/**
 * Endpoints the device's token opens, from what the signed-in user can see.
 * Pending until every list has loaded, so a partial list never reads as empty.
 */
function useEndpoints(device: Device) {
  const me = useQuery(meQuery)
  const providers = useQuery(providersQuery)
  const toolkits = useQuery(toolkitsQuery)
  const profiles = useQueries({ queries: (providers.data ?? []).map((p) => profilesQuery(p.id)) })
  const all = [me, providers, toolkits, ...profiles]
  const error = all.find((query) => query.isError)?.error
  const retry = () => all.filter((query) => query.isError).forEach((query) => void query.refetch())
  if (!me.data || !providers.data || !toolkits.data || profiles.some((query) => !query.data))
    return { endpoints: [], pending: !error, error, retry }
  const byProvider = new Map(providers.data.map((p, index) => [p.id, profiles[index]?.data ?? []]))
  return {
    endpoints: reachableEndpoints(deviceReach(userReach(me.data), device), providers.data, byProvider, toolkits.data),
    pending: false,
    error: undefined,
    retry,
  }
}

/** Access in a stable form, so re-picking the same targets in another order is no change. */
const accessKey = (access: DeviceAccess) =>
  access.mode === "owner"
    ? "owner"
    : access.targets
        .map((t) => `${t.providerId}/${t.profileId ?? ""}`)
        .sort()
        .join(",")

/** The access choice with an explicit save, since saving closes the device's sessions. */
function AccessSection({
  device,
  draft,
  setDraft,
  dirty,
}: {
  device: Device
  draft: DeviceAccess
  setDraft: (next: DeviceAccess) => void
  dirty: boolean
}) {
  const update = useUpdateDevice()
  const empty = reachesNothing(draft)
  return (
    <Section title="Can use">
      <DeviceAccessField id={`device-${device.id}-access`} value={draft} onChange={setDraft} />
      {dirty ? (
        <div className="flex items-center gap-2 pt-1.5">
          <Button
            size="sm"
            disabled={update.isPending || empty}
            onClick={() =>
              update.mutate({ id: device.id, patch: { access: draft } }, { onSuccess: () => update.reset() })
            }
          >
            {update.isPending ? "Saving" : "Save access"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(device.access)
              update.reset()
            }}
          >
            Discard
          </Button>
          <span className="text-xs text-muted-foreground">
            {empty
              ? "Choose at least one MCP or profile."
              : "Unsaved changes. Saving reconnects this device's open sessions."}
          </span>
        </div>
      ) : null}
      {update.error ? <ErrorText>{errorMessage(update.error)}</ErrorText> : null}
    </Section>
  )
}
