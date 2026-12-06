import { useQueries, useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import type { Reach } from "@/lib/access"
import { errorMessage, type AccessTarget } from "@/lib/api"
import { profilesQuery, providersQuery } from "@/lib/queries"
import { ErrorText } from "./field"

/**
 * Checklist of MCPs with their profiles. Checking an MCP grants all of it,
 * including profiles added later; otherwise single profiles can be picked.
 * `limit` disables what the subject's owner cannot grant.
 */
export function AccessPicker({
  id,
  value,
  onChange,
  limit,
}: {
  id: string
  value: readonly AccessTarget[]
  onChange: (next: AccessTarget[]) => void
  limit?: Reach
}) {
  const providers = useQuery(providersQuery)
  const profiles = useQueries({ queries: (providers.data ?? []).map((p) => profilesQuery(p.id)) })

  if (providers.isPending) return <p className="text-muted-foreground">Loading</p>
  if (providers.isError)
    return (
      <div className="flex items-center gap-2">
        <ErrorText>{errorMessage(providers.error)}</ErrorText>
        <Button type="button" variant="outline" size="xs" onClick={() => void providers.refetch()}>
          Retry
        </Button>
      </div>
    )
  if (providers.data.length === 0) return <p className="text-muted-foreground">No MCPs yet.</p>

  const whole = (providerId: string) => value.some((t) => t.providerId === providerId && !t.profileId)
  const single = (profileId: string) => value.some((t) => t.profileId === profileId)

  return (
    <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
      {providers.data.map((provider, index) => {
        const all = whole(provider.id)
        const rowId = `${id}-${provider.id}`
        const query = profiles[index]
        const list = query?.data ?? []
        const some = !all && value.some((t) => t.providerId === provider.id && t.profileId)
        return (
          <li key={provider.id} className="grid py-1">
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 px-3.5 py-1">
              <Checkbox
                id={rowId}
                checked={all ? true : some ? "indeterminate" : false}
                disabled={limit ? !limit.provider(provider.id) : false}
                onCheckedChange={(next) =>
                  onChange(
                    next === true
                      ? [...value.filter((t) => t.providerId !== provider.id), { providerId: provider.id }]
                      : value.filter((t) => !(t.providerId === provider.id && !t.profileId)),
                  )
                }
              />
              <Label htmlFor={rowId} className="min-w-0 flex-1 truncate font-medium">
                {provider.name}
              </Label>
              {all ? <span className="text-xs text-muted-foreground">Every profile, including new ones</span> : null}
            </div>
            {query?.isPending ? (
              <p className="py-1 pr-3.5 pl-10 text-muted-foreground">Loading profiles</p>
            ) : query?.isError ? (
              <div className="flex min-h-8 items-center gap-2 pr-3.5 pl-10">
                <span className="text-destructive">Profiles did not load: {errorMessage(query.error)}</span>
                <Button type="button" variant="outline" size="xs" onClick={() => void query.refetch()}>
                  Retry
                </Button>
              </div>
            ) : null}
            {list.map((profile) => {
              const profileRowId = `${id}-${profile.id}`
              return (
                <div key={profile.id} className="flex h-8 items-center gap-3 pr-3.5 pl-10">
                  <Checkbox
                    id={profileRowId}
                    checked={all || single(profile.id)}
                    disabled={all || (limit ? !limit.profile(profile) : false)}
                    // Included by the whole MCP: still on, so it keeps full contrast.
                    className={all ? "disabled:opacity-100" : undefined}
                    onCheckedChange={(next) =>
                      onChange(
                        next === true
                          ? [...value, { providerId: provider.id, profileId: profile.id }]
                          : value.filter((t) => t.profileId !== profile.id),
                      )
                    }
                  />
                  <Label
                    htmlFor={profileRowId}
                    className={`min-w-0 flex-1 truncate font-normal ${all ? "peer-disabled:opacity-100" : ""}`}
                  >
                    {profile.name}
                  </Label>
                </div>
              )
            })}
          </li>
        )
      })}
    </ul>
  )
}
