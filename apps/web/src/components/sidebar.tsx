import { useQueries, useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ChevronRightIcon, PlusIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { errorMessage, type Device, type Profile, type Provider, type Toolkit } from "@/lib/api"
import { type NavSectionId, updatePrefs, usePrefs } from "@/lib/prefs"
import { devicesQuery, healthQuery, meQuery, profilesQuery, providersQuery, toolkitsQuery, useIsAdmin } from "@/lib/queries"
import { cn } from "@/lib/utils"
import { DeviceDialog } from "./device-dialog"
import { ProviderDialog } from "./provider-dialog"
import { aggregateStatus, StatusDot } from "./status"
import { ToolkitDialog } from "./toolkit-dialog"

/** Collapsible MCP tree, toolkits, devices, settings links, daemon health. */
export function Sidebar() {
  const providers = useQuery(providersQuery)
  const toolkits = useQuery(toolkitsQuery)
  const devices = useQuery(devicesQuery)
  const admin = useIsAdmin()

  return (
    <nav
      aria-label="Main"
      className="flex max-h-72 shrink-0 flex-col border-b bg-sidebar md:h-full md:max-h-none md:w-60 md:border-r md:border-b-0"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3.5">
        <img src="/favicon.svg" alt="" className="size-5 rounded-[5px]" />
        <Link to="/" className="font-semibold tracking-tight">
          mcproxy
        </Link>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <NavSection id="mcps" label="MCPs" count={providers.data?.length}>
          <McpTree providers={providers} />
        </NavSection>

        {admin || (toolkits.data?.length ?? 0) > 0 ? (
          <NavSection id="toolkits" label="Toolkits" count={toolkits.data?.length}>
            <ToolkitList toolkits={toolkits} />
          </NavSection>
        ) : null}

        <NavSection id="devices" label="Devices" count={devices.data?.length}>
          <DeviceList devices={devices} />
        </NavSection>

        <NavSection id="settings" label="Settings">
          <Link to="/settings/account" className={navItem(1)}>
            Account
          </Link>
          {admin ? (
            <Link to="/settings/users" className={navItem(1)}>
              Users
            </Link>
          ) : null}
          <Link to="/settings/daemon" className={navItem(1)}>
            Daemon
          </Link>
          <Link to="/settings/clients" className={navItem(1)}>
            Clients
          </Link>
        </NavSection>
      </div>

      <SignedIn />
      <DaemonStatus />
    </nav>
  )
}

const navItem = (depth: 0 | 1) =>
  cn(
    "flex h-7 items-center gap-2 rounded-md pr-2 outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring",
    "data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium",
    depth === 0 ? "pl-3.5" : "pl-7",
  )

function NavSection({
  id,
  label,
  count,
  children,
}: {
  id: NavSectionId
  label: string
  count?: number
  children: ReactNode
}) {
  const prefs = usePrefs()
  const open = !prefs.collapsed.includes(id)
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) =>
        updatePrefs({
          collapsed: next ? prefs.collapsed.filter((item) => item !== id) : [...prefs.collapsed, id],
        })
      }
    >
      <CollapsibleTrigger className="group flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className="size-3.5 transition-transform duration-150 group-data-[state=open]:rotate-90" />
        {label}
        {count !== undefined ? <span className="ml-auto tabular-nums">{count}</span> : null}
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-px pt-0.5 pb-2">{children}</CollapsibleContent>
    </Collapsible>
  )
}

function McpTree({ providers }: { providers: ReturnType<typeof useQuery<Provider[]>> }) {
  const admin = useIsAdmin()
  const list = providers.data ?? []
  const profiles = useQueries({ queries: list.map((provider) => profilesQuery(provider.id)) })

  if (providers.isPending) return <p className="px-3.5 py-1 text-muted-foreground">Loading</p>
  if (providers.isError) {
    return (
      <div className="grid gap-2 px-3.5 py-1">
        <p role="alert" className="text-destructive">
          {errorMessage(providers.error)}
        </p>
        <Button variant="outline" size="xs" className="justify-self-start" onClick={() => providers.refetch()}>
          Retry
        </Button>
      </div>
    )
  }

  return (
    <>
      {list.length === 0 ? <p className="px-3.5 py-1 text-muted-foreground">No MCPs yet</p> : null}
      {list.map((provider, index) => {
        const nested = profiles[index]?.data ?? []
        return <ProviderNode key={provider.id} provider={provider} profiles={nested} />
      })}
      {admin ? (
        <ProviderDialog
          trigger={
            <button type="button" className={cn(navItem(0), "w-full text-link")}>
              <PlusIcon className="size-3.5" /> Add MCP
            </button>
          }
        />
      ) : null}
    </>
  )
}

/** One MCP row with its profiles nested below. The chevron collapses the profile list. */
function ProviderNode({ provider, profiles }: { provider: Provider; profiles: Profile[] }) {
  const prefs = usePrefs()
  const open = !prefs.collapsedProviders.includes(provider.id)
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) =>
        updatePrefs({
          collapsedProviders: next
            ? prefs.collapsedProviders.filter((id) => id !== provider.id)
            : [...prefs.collapsedProviders, provider.id],
        })
      }
      className="grid gap-px"
    >
      <div className="flex items-center">
        {/* 24px target; the spacer keeps MCPs without profiles aligned. */}
        {profiles.length > 0 ? (
          <CollapsibleTrigger
            aria-label={`${open ? "Collapse" : "Expand"} ${provider.name} profiles`}
            className="group flex h-7 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRightIcon className="size-3.5 transition-transform duration-150 group-data-[state=open]:rotate-90" />
          </CollapsibleTrigger>
        ) : (
          <span aria-hidden className="w-6 shrink-0" />
        )}
        <Link
          to="/providers/$providerId"
          params={{ providerId: provider.id }}
          activeOptions={{ exact: true }}
          className={cn(navItem(0), "min-w-0 flex-1 pl-1")}
        >
          <StatusDot status={aggregateStatus(profiles)} />
          <span className="min-w-0 flex-1 truncate">{provider.name}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{provider.transport.type}</span>
        </Link>
      </div>
      <CollapsibleContent className="grid gap-px">
        {profiles.map((profile) => (
          <Link
            key={profile.id}
            to="/providers/$providerId/profiles/$profileId"
            params={{ providerId: provider.id, profileId: profile.id }}
            className={cn(navItem(1), "pl-9")}
          >
            <StatusDot status={profile.status} />
            <span className="min-w-0 flex-1 truncate">{profile.name}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{profile.authType}</span>
          </Link>
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

function ToolkitList({ toolkits }: { toolkits: ReturnType<typeof useQuery<Toolkit[]>> }) {
  const admin = useIsAdmin()
  if (toolkits.isPending) return <p className="px-3.5 py-1 text-muted-foreground">Loading</p>
  if (toolkits.isError) {
    return (
      <p role="alert" className="px-3.5 py-1 text-destructive">
        {errorMessage(toolkits.error)}
      </p>
    )
  }
  return (
    <>
      {toolkits.data.map((toolkit) => (
        <Link key={toolkit.id} to="/toolkit/$toolkitId" params={{ toolkitId: toolkit.id }} className={navItem(0)}>
          <span className="min-w-0 flex-1 truncate">{toolkit.name}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{toolkit.members.length}</span>
        </Link>
      ))}
      {admin ? (
        <ToolkitDialog
          mode={{ kind: "create" }}
          trigger={
            <button type="button" className={cn(navItem(0), "w-full text-link")}>
              <PlusIcon className="size-3.5" /> Add toolkit
            </button>
          }
        />
      ) : null}
    </>
  )
}

/** The signed-in user's devices; each opens its token and endpoints. */
function DeviceList({ devices }: { devices: ReturnType<typeof useQuery<Device[]>> }) {
  if (devices.isPending) return <p className="px-3.5 py-1 text-muted-foreground">Loading</p>
  if (devices.isError) {
    return (
      <p role="alert" className="px-3.5 py-1 text-destructive">
        {errorMessage(devices.error)}
      </p>
    )
  }
  return (
    <>
      {devices.data.map((device) => (
        <Link key={device.id} to="/devices/$deviceId" params={{ deviceId: device.id }} className={navItem(0)}>
          <span className="min-w-0 flex-1 truncate">{device.name}</span>
        </Link>
      ))}
      <DeviceDialog
        mode={{ kind: "create" }}
        trigger={
          <button type="button" className={cn(navItem(0), "w-full text-link")}>
            <PlusIcon className="size-3.5" /> Add device
          </button>
        }
      />
    </>
  )
}

/** Who is signed in; opens the account page with sign out. */
function SignedIn() {
  const me = useQuery(meQuery).data
  if (!me) return null
  return (
    <Link
      to="/settings/account"
      className="flex h-9 shrink-0 items-center gap-2 border-t px-3.5 outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span aria-hidden className="grid size-5 shrink-0 place-content-center rounded-full bg-secondary text-[11px] font-semibold uppercase">
        {me.name.slice(0, 1)}
      </span>
      <span className="min-w-0 flex-1 truncate">{me.name}</span>
      <span className="text-xs text-muted-foreground">{me.role === "admin" ? "Admin" : "Member"}</span>
    </Link>
  )
}

function DaemonStatus() {
  const health = useQuery(healthQuery)
  const online = health.isSuccess
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-t px-3.5 text-xs text-muted-foreground" role="status">
      <span
        aria-hidden
        className={cn("size-2 rounded-full", online ? "bg-success" : health.isPending ? "bg-muted-foreground/40" : "bg-destructive")}
      />
      {online ? (
        <>
          Daemon {health.data.version}
          <span className="ml-auto font-mono">{health.data.platform}</span>
        </>
      ) : health.isPending ? (
        "Daemon"
      ) : (
        "Daemon offline"
      )}
    </div>
  )
}
