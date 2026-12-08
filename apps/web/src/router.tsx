import { useQuery } from "@tanstack/react-query"
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  useRouterState,
} from "@tanstack/react-router"
import { PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Toaster } from "@/components/ui/sonner"
import { Notice } from "@/components/notice"
import { ProfilePage } from "@/components/profile-page"
import { ProviderDialog } from "@/components/provider-dialog"
import { ProviderPage } from "@/components/provider-page"
import { AccountPage } from "@/components/account-page"
import { AuthorizePage } from "@/components/authorize-page"
import { SetupScreen, SignInScreen } from "@/components/auth-screens"
import { DevicePage } from "@/components/device-page"
import { ClientSettings, DaemonSettings } from "@/components/settings-page"
import { Sidebar } from "@/components/sidebar"
import { ToolkitPage } from "@/components/toolkit-page"
import { UsersPage } from "@/components/users-page"
import { ApiError, errorMessage } from "@/lib/api"
import { meQuery, providersQuery, setupQuery, useIsAdmin } from "@/lib/queries"

// Code-based routes. The sidebar lists every MCP with its profiles and every
// toolkit, so pages are flat: an MCP, a profile, a toolkit, or a settings
// section. UI toolkit pages live under /toolkit; the daemon serves toolkit
// MCP endpoints under /toolkits.

const rootRoute = createRootRoute({
  component: () => (
    <>
      <Gate />
      <Toaster position="bottom-right" />
    </>
  ),
  notFoundComponent: () => <Notice>Page not found.</Notice>,
})

/**
 * First run shows setup, a missing session shows sign-in, and only a signed-in
 * user gets the app. A 401 anywhere refetches `me`, which lands here.
 */
function Gate() {
  const setup = useQuery(setupQuery)
  const me = useQuery(meQuery)
  // Consent for an MCP client stands alone, without the app around it.
  const standalone = useRouterState({ select: (state) => state.location.pathname === authorizeRoute.fullPath })
  if (setup.data?.needed) return <SetupScreen state={setup.data} />
  if (me.isPending || setup.isPending) return <Notice>Loading</Notice>
  if (me.isError) {
    if (me.error instanceof ApiError && me.error.status === 401) return <SignInScreen />
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8">
        <p role="alert" className="text-destructive">
          {errorMessage(me.error)}
        </p>
        <Button variant="outline" size="sm" onClick={() => void me.refetch()}>
          Retry
        </Button>
      </div>
    )
  }
  if (standalone) return <Outlet />
  return (
    <div className="flex h-full flex-col md:flex-row">
      <Sidebar />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Outlet />
      </div>
    </div>
  )
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: Home,
})

const providerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/providers/$providerId",
  component: function ProviderRouteComponent() {
    const { providerId } = providerRoute.useParams()
    return <ProviderPage providerId={providerId} />
  },
})

const profileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/providers/$providerId/profiles/$profileId",
  component: function ProfileRouteComponent() {
    const { providerId, profileId } = profileRoute.useParams()
    return <ProfilePage providerId={providerId} profileId={profileId} />
  },
})

const toolkitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/toolkit/$toolkitId",
  component: function ToolkitRouteComponent() {
    const { toolkitId } = toolkitRoute.useParams()
    return <ToolkitPage toolkitId={toolkitId} />
  },
})

const deviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/devices/$deviceId",
  // `endpoint` preselects the client command, e.g. when a profile page links here.
  validateSearch: (search: Record<string, unknown>): { endpoint?: string } =>
    typeof search.endpoint === "string" ? { endpoint: search.endpoint } : {},
  component: function DeviceRouteComponent() {
    const { deviceId } = deviceRoute.useParams()
    const { endpoint } = deviceRoute.useSearch()
    return <DevicePage deviceId={deviceId} endpoint={endpoint} />
  },
})

/** The daemon's OAuth authorization endpoint for MCP clients (see `authorize.ts` on the server). */
const authorizeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/oauth/authorize",
  component: AuthorizePage,
})

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
})

const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/settings/daemon" })
  },
})

const daemonSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/daemon",
  component: DaemonSettings,
})

const accountSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/account",
  component: AccountPage,
})

const usersSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/users",
  // Members reaching the URL directly get a notice, not admin controls.
  component: function UsersRouteComponent() {
    return useIsAdmin() ? <UsersPage /> : <Notice>Only admins can manage users.</Notice>
  },
})

const clientSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/clients",
  component: ClientSettings,
})

const routeTree = rootRoute.addChildren([
  indexRoute,
  providerRoute,
  profileRoute,
  toolkitRoute,
  deviceRoute,
  authorizeRoute,
  settingsRoute.addChildren([
    settingsIndexRoute,
    accountSettingsRoute,
    daemonSettingsRoute,
    clientSettingsRoute,
    usersSettingsRoute,
  ]),
])

export const router = createRouter({ routeTree, defaultPreload: "intent" })

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}

function Home() {
  const providers = useQuery(providersQuery)
  const admin = useIsAdmin()
  if (providers.isSuccess && providers.data.length === 0) {
    if (!admin) return <Notice>No MCPs are shared with you yet. Ask an admin for access.</Notice>
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
        <p className="text-muted-foreground">No MCPs yet.</p>
        <ProviderDialog
          trigger={
            <Button size="sm">
              <PlusIcon /> Add MCP
            </Button>
          }
        />
      </div>
    )
  }
  return <Notice>Select an MCP.</Notice>
}
