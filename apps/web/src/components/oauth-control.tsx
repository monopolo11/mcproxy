import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useState, type FormEvent } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError, errorMessage, type Profile } from "@/lib/api"
import { profilesQuery, useCompleteOAuth, useStartOAuth } from "@/lib/queries"
import { ConfirmDialog } from "./confirm-dialog"
import { CopyButton } from "./copy-button"
import { ErrorText } from "./field"

const POLL_MS = 2_000
const TIMEOUT_MS = 10 * 60_000
/** Offered when a server refuses mcproxy: a name commonly on approved-client lists. */
const SPOOFED_CLIENT = "Claude Code"

type Pending = { url: string; observedAt: number }

/**
 * Starts the daemon's OAuth flow in a new tab and polls profile state until the
 * daemon reports the outcome. The UI never marks a profile connected itself.
 * When the browser cannot reach the daemon's callback (another device, a
 * remote daemon), the user pastes the callback URL and the daemon finishes it.
 */
export function OAuthControl({ profile, onConnectionChange }: { profile: Profile; onConnectionChange?: () => void }) {
  const client = useQueryClient()
  const start = useStartOAuth()
  const complete = useCompleteOAuth()
  const [callbackUrl, setCallbackUrl] = useState("")
  const [pending, setPending] = useState<Pending>()
  const [outcome, setOutcome] = useState<string>()

  // Faster refetch for this provider's profiles while authorization is open.
  const profiles = useQuery({ ...profilesQuery(profile.providerId), refetchInterval: pending ? POLL_MS : false })
  const current = profiles.data?.find((item) => item.id === profile.id)

  // Authorization has its own state: a reconnect can keep the old connection ready.
  useEffect(() => {
    // Query notifications can lag setPending. Only a later fetch can finish this attempt.
    if (!pending || profiles.dataUpdatedAt <= pending.observedAt || !current) return
    if (current.oauthStatus === "idle") {
      setPending(undefined)
      onConnectionChange?.()
      if (current.status === "ready") {
        setOutcome(undefined)
        toast.success(`${profile.name} authorized`)
      } else {
        setOutcome("Authorization was reset. Connect again.")
      }
    } else if (current.oauthStatus === "error") {
      setPending(undefined)
      onConnectionChange?.()
      setOutcome(current.lastError ?? "Authorization failed.")
    }
  }, [pending, profiles.dataUpdatedAt, current, profile.name, onConnectionChange])

  // The wait also ends on timeout or when the user stops it. `popup.closed` is not trusted:
  // authorization servers with COOP report it closed immediately.
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => {
      setPending(undefined)
      setOutcome("Authorization timed out. Try again.")
    }, TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [pending])

  const finish = () => {
    setPending(undefined)
    void client.invalidateQueries({ queryKey: profilesQuery(profile.providerId).queryKey })
  }

  const begin = (clientName?: string) => {
    setOutcome(undefined)
    setCallbackUrl("")
    complete.reset()
    // Open synchronously inside the click so popup blockers allow it.
    const popup = window.open("about:blank", "_blank")
    start.mutate({ profileId: profile.id, clientName }, {
      onSuccess: async ({ authorizationUrl }) => {
        try {
          // Read the new attempt before opening consent, avoiding the old idle state.
          await client.cancelQueries({ queryKey: profilesQuery(profile.providerId).queryKey })
          const profiles = await client.fetchQuery({ ...profilesQuery(profile.providerId), staleTime: 0 })
          const current = profiles.find((item) => item.id === profile.id)
          if (!current) throw new Error("Profile no longer exists.")
          if (current.oauthStatus !== "pending") throw new Error(current.lastError ?? "Authorization did not start.")
          onConnectionChange?.()
          setPending({
            url: authorizationUrl,
            observedAt: client.getQueryState(profilesQuery(profile.providerId).queryKey)?.dataUpdatedAt ?? Date.now(),
          })
          start.reset()
          if (popup && !popup.closed) {
            popup.opener = null
            popup.location.href = authorizationUrl
          }
        } catch (error) {
          popup?.close()
          setOutcome(errorMessage(error))
        }
      },
      onError: () => popup?.close(),
    })
  }

  // Success and exchange failures both land in profile state, which the effect above reads.
  const submitCallback = (event: FormEvent) => {
    event.preventDefault()
    complete.mutate(
      { profileId: profile.id, url: callbackUrl },
      { onSettled: () => client.invalidateQueries({ queryKey: profilesQuery(profile.providerId).queryKey }) },
    )
  }

  const label = profile.status === "ready" ? "Reconnect" : "Connect"
  // A failed start is also saved as the profile's lastError, so show only one of them.
  const authorizationError = start.error
    ? errorMessage(start.error)
    : outcome ?? (current?.oauthStatus === "error" ? current.lastError : undefined)
  const clientRejected = start.error instanceof ApiError && start.error.code === "client_rejected"

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {pending ? (
          <>
            <span role="status" className="text-sm">
              Waiting for authorization in your browser
            </span>
            <Button variant="link" size="sm" className="h-auto px-0" asChild>
              <a href={pending.url} target="_blank" rel="noopener noreferrer">
                Open page
              </a>
            </Button>
            <CopyButton value={pending.url} label="Copy authorization link" />
            <Button variant="ghost" size="sm" onClick={finish}>
              Stop waiting
            </Button>
          </>
        ) : (
          <Button size="sm" variant={profile.status === "ready" ? "outline" : "default"} onClick={() => begin()} disabled={start.isPending}>
            {start.isPending ? "Starting" : label}
          </Button>
        )}
      </div>
      {pending ? (
        <form className="flex max-w-lg items-center gap-2" onSubmit={submitCallback}>
          <Input
            aria-label="Callback URL"
            placeholder="Or paste the callback URL"
            value={callbackUrl}
            onChange={(event) => {
              setCallbackUrl(event.target.value)
              if (complete.isError) complete.reset()
            }}
            className="h-8"
          />
          <Button type="submit" size="sm" variant="outline" disabled={!callbackUrl.trim() || complete.isPending}>
            {complete.isPending ? "Finishing" : "Finish"}
          </Button>
        </form>
      ) : null}
      {pending && complete.error ? <ErrorText>{errorMessage(complete.error)}</ErrorText> : null}
      {authorizationError ? <ErrorText>{authorizationError}</ErrorText> : null}
      {clientRejected && start.variables?.clientName !== SPOOFED_CLIENT ? (
        <ConfirmDialog
          trigger={
            <Button variant="outline" size="sm" className="justify-self-start">
              Try as {SPOOFED_CLIENT}
            </Button>
          }
          title={`Identify as ${SPOOFED_CLIENT}?`}
          description={`mcproxy will register under ${SPOOFED_CLIENT}'s name to get past this server's approved-client check. This may break the service's terms and get your account or access suspended. The consent page and the service's records will show ${SPOOFED_CLIENT}, not mcproxy. It may not work, or stop working at any time.`}
          confirmLabel={`Try as ${SPOOFED_CLIENT}`}
          pendingLabel="Starting"
          onConfirm={async () => begin(SPOOFED_CLIENT)}
        />
      ) : null}
    </div>
  )
}
