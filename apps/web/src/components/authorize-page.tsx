import { useMutation, useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { api, errorMessage } from "@/lib/api"
import { meQuery } from "@/lib/queries"
import { AuthLayout } from "./auth-screens"
import { ErrorText } from "./field"

/**
 * Consent for an MCP client's OAuth request. The query is the client's own,
 * read raw so values like `state` reach the daemon exactly as sent. Allowing
 * gives the client a device with the signed-in user's access.
 */
export function AuthorizePage() {
  const [params] = useState(() => Object.fromEntries(new URLSearchParams(window.location.search)))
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
  const { clientName, clientHost } = request.data.client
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
