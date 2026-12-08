import { useMutation, useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { api, errorMessage } from "@/lib/api"
import { meQuery } from "@/lib/queries"
import { AuthLayout } from "./auth-screens"
import { ErrorText } from "./field"

// The client's query, captured at load: the router may rewrite the URL's
// search when it mounts, and values like `state` must reach the daemon as sent.
// Clients always arrive here with a full page load.
const loaded = Object.fromEntries(new URLSearchParams(window.location.search))

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"])
/** Where the browser goes after the answer, when that is not the client's own host. */
function destination(redirectUri: string, clientHost: string) {
  const url = new URL(redirectUri)
  if (url.protocol === "http:" && loopback.has(url.hostname)) return "this computer"
  if (url.protocol === "https:") return url.host === clientHost ? undefined : url.host
  // Custom schemes, e.g. `com.example.app:/callback`, often have no host.
  return url.host ? `${url.protocol}//${url.host}` : redirectUri.split("?")[0]
}

/**
 * Consent for an MCP client's OAuth request. Allowing gives the client a
 * device with the signed-in user's access.
 */
export function AuthorizePage() {
  const params = loaded
  const me = useQuery(meQuery)
  const request = useQuery({
    queryKey: ["authorize", params],
    queryFn: () => api.describeAuthorization(params),
    retry: false,
    staleTime: Infinity,
  })
  const [sent, setSent] = useState(false)
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.decideAuthorization(params, approve),
    onSuccess: ({ redirect }) => {
      setSent(true)
      window.location.assign(redirect)
    },
  })

  if (request.isPending) return <AuthLayout title="Authorize client">Loading</AuthLayout>
  if (request.isError)
    return (
      <AuthLayout title="Cannot authorize">
        <ErrorText>{errorMessage(request.error)}</ErrorText>
      </AuthLayout>
    )
  const { clientName, clientHost, redirectUri } = request.data.client
  const returnsTo = destination(redirectUri, clientHost)
  if (sent)
    return (
      <AuthLayout title={`Back to ${clientName}`}>
        <p>You can close this window.</p>
      </AuthLayout>
    )
  return (
    <AuthLayout title={`Authorize ${clientName}`}>
      <div className="grid gap-2">
        <p>
          {clientName === clientHost ? null : <span className="font-medium">{clientName} </span>}
          <span>from </span>
          <code className="font-mono text-xs">{clientHost}</code>
          <span> wants to use your MCPs as {me.data?.email ?? "you"}.</span>
          {returnsTo ? <span> It returns to {returnsTo}.</span> : null}
        </p>
        <p>It gets a device with your access. Narrow or remove it under Devices.</p>
      </div>
      {decide.error ? <ErrorText>{errorMessage(decide.error)}</ErrorText> : null}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="outline" size="lg" disabled={decide.isPending} onClick={() => decide.mutate(false)}>
          Deny
        </Button>
        <Button size="lg" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
          Allow
        </Button>
      </div>
    </AuthLayout>
  )
}
