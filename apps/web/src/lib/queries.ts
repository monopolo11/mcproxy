import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  api,
  type DeviceInput,
  type DevicePatch,
  type SetupInput,
  type UserInput,
  type UserPatch,
  type Profile,
  type ProfileInput,
  type ProfilePatch,
  type ProviderInput,
  type TokenOwner,
  type Toolkit,
  type ToolkitInput,
  type ToolkitPatch,
  type UpdateChannel,
  type UpdateStatus,
} from "./api"

// Query data excludes secrets. Sensitive mutations are discarded when their
// observer resets or unmounts; token reveal components own the visible copy.

export const healthQuery = queryOptions({
  queryKey: ["health"],
  queryFn: api.health,
  refetchInterval: 15_000,
  retry: false,
})

/** Polls quickly while an update runs, so the page notices the restart. */
export const updateQuery = queryOptions({
  queryKey: ["update"],
  queryFn: api.update,
  refetchInterval: (query) => (query.state.data?.applying ? 2_000 : 60_000),
  retry: false,
})

/** Channel changes, checks and applying all answer with the new status. */
export function useUpdateAction<T>(action: (input: T) => Promise<UpdateStatus>) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: action,
    onSuccess: (status) => client.setQueryData(updateQuery.queryKey, status),
  })
}

export const useSetUpdateChannel = () => useUpdateAction<UpdateChannel>(api.setUpdateChannel)
export const useCheckUpdate = () => useUpdateAction<void>(api.checkUpdate)
export const useApplyUpdate = () => useUpdateAction<void>(api.applyUpdate)

export const providersQuery = queryOptions({
  queryKey: ["providers"],
  queryFn: async () => (await api.listProviders()).providers,
})

export const profilesQuery = (providerId: string) =>
  queryOptions({
    queryKey: ["providers", providerId, "profiles"],
    queryFn: async () => (await api.listProfiles(providerId)).profiles,
  })

/** The auth an HTTP provider asks for, probed once per dialog open. */
export const authDiscoveryQuery = (providerId: string) =>
  queryOptions({
    queryKey: ["providers", providerId, "auth"],
    queryFn: async () => (await api.discoverAuth(providerId)).authType,
    retry: false,
  })

export const toolkitsQuery = queryOptions({
  queryKey: ["toolkits"],
  queryFn: async () => (await api.listToolkits()).toolkits,
})

/**
 * The upstream's tools. Fetching opens an upstream connection, so results stay
 * fresh until a test replaces them or the profile's credentials change.
 */
export const toolsQuery = (profileId: string) =>
  queryOptions({
    queryKey: ["profiles", profileId, "tools"],
    queryFn: async () => (await api.listTools(profileId)).tools,
    staleTime: Infinity,
    retry: false,
  })

export function useCreateProvider() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: ProviderInput) => api.createProvider(input),
    onSuccess: () => client.invalidateQueries({ queryKey: providersQuery.queryKey }),
  })
}

export function useDeleteProvider() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (providerId: string) => api.deleteProvider(providerId),
    onSuccess: (_, providerId) => {
      client.removeQueries({ queryKey: profilesQuery(providerId).queryKey })
      // Toolkits lose the deleted profiles as members.
      void client.invalidateQueries({ queryKey: toolkitsQuery.queryKey })
      return client.invalidateQueries({ queryKey: providersQuery.queryKey, exact: true })
    },
  })
}

export function useEnableRoot() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (providerId: string) => api.enableRoot(providerId),
    onSuccess: () => client.invalidateQueries({ queryKey: providersQuery.queryKey, exact: true }),
  })
}

export function useDisableRoot() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (providerId: string) => api.disableRoot(providerId),
    onSuccess: () => client.invalidateQueries({ queryKey: providersQuery.queryKey, exact: true }),
  })
}

export function useCreateProfile(providerId: string) {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: ProfileInput) => api.createProfile(providerId, input),
    onSuccess: () => {
      // The provider's root prefixes change with its profile count.
      void client.invalidateQueries({ queryKey: providersQuery.queryKey, exact: true })
      return client.invalidateQueries({ queryKey: profilesQuery(providerId).queryKey })
    },
  })
}

/** Writes a fresh profile into its provider's cached list. */
function useReplaceProfile() {
  const client = useQueryClient()
  return (profile: Profile) => {
    client.setQueryData(profilesQuery(profile.providerId).queryKey, (list) =>
      list?.map((item) => (item.id === profile.id ? profile : item)),
    )
  }
}

export function useUpdateProfile() {
  const client = useQueryClient()
  const replace = useReplaceProfile()
  return useMutation({
    gcTime: 0,
    mutationFn: ({ id, patch }: { id: string; patch: ProfilePatch }) =>
      api.updateProfile(id, patch),
    onSuccess: ({ profile }) => {
      client.removeQueries({ queryKey: toolsQuery(profile.id).queryKey })
      replace(profile)
    },
  })
}

export function useDeleteProfile() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (profile: Profile) => api.deleteProfile(profile.id),
    onSuccess: (_, profile) => {
      void client.invalidateQueries({ queryKey: toolkitsQuery.queryKey })
      void client.invalidateQueries({ queryKey: providersQuery.queryKey, exact: true })
      return client.invalidateQueries({ queryKey: profilesQuery(profile.providerId).queryKey })
    },
  })
}

export function useRotateToken() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (owner: TokenOwner) => api.rotateToken(owner),
    // A device page shows when its token was issued.
    onSuccess: (_, owner) =>
      owner.kind === "device" ? client.invalidateQueries({ queryKey: devicesQuery.queryKey }) : undefined,
  })
}

/** Fetches the current token on demand; the caller keeps it in component state. */
export function useRevealToken() {
  return useMutation({ gcTime: 0, mutationFn: (owner: TokenOwner) => api.revealToken(owner) })
}

export function useTestProfile() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (profile: Profile) => api.testProfile(profile.id),
    // A passing test already listed the tools; reuse them instead of reconnecting.
    onSuccess: ({ ok, tools }, profile) => {
      if (ok && tools) client.setQueryData(toolsQuery(profile.id).queryKey, tools)
    },
    // A test can change status or lastError on the daemon side.
    onSettled: (_, __, profile) =>
      client.invalidateQueries({ queryKey: profilesQuery(profile.providerId).queryKey }),
  })
}

export function useStartOAuth() {
  return useMutation({
    gcTime: 0,
    mutationFn: ({ profileId, clientName }: { profileId: string; clientName?: string }) =>
      api.startOAuth(profileId, clientName),
  })
}

export function useCompleteOAuth() {
  return useMutation({
    gcTime: 0,
    mutationFn: ({ profileId, url }: { profileId: string; url: string }) => api.completeOAuth(profileId, url),
  })
}

export function useCreateToolkit() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: ToolkitInput) => api.createToolkit(input),
    onSuccess: () => client.invalidateQueries({ queryKey: toolkitsQuery.queryKey }),
  })
}

export function useUpdateToolkit() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: ToolkitPatch }) => api.updateToolkit(id, patch),
    onSuccess: ({ toolkit }) =>
      client.setQueryData(toolkitsQuery.queryKey, (list) =>
        list?.map((item) => (item.id === toolkit.id ? toolkit : item)),
      ),
  })
}

export function useDeleteToolkit() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (toolkit: Toolkit) => api.deleteToolkit(toolkit.id),
    onSuccess: () => client.invalidateQueries({ queryKey: toolkitsQuery.queryKey }),
  })
}

/**
 * First-run state; once an account exists it never changes back. A remote
 * origin waits for the owner to be made on loopback, so it checks again.
 */
export const setupQuery = queryOptions({
  queryKey: ["setup"],
  queryFn: api.setup,
  staleTime: Infinity,
  retry: false,
  refetchInterval: (query) => (query.state.data?.needed && !query.state.data.local ? 5_000 : false),
})

/** The signed-in user. A 401 means signed out; the app shell shows sign-in. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => (await api.me()).user,
  retry: false,
  staleTime: 30_000,
})

/** True when the signed-in user is an admin; false while unknown. */
export function useIsAdmin() {
  return useQuery(meQuery).data?.role === "admin"
}

/** Signing in or out changes everything the daemon shows, so every query restarts. */
function useResetSession() {
  const client = useQueryClient()
  return async () => {
    // `me` stays so the gate keeps its observer; refetching it switches screens.
    client.removeQueries({ predicate: (query) => !["setup", "health", "me"].includes(String(query.queryKey[0])) })
    await client.refetchQueries({ queryKey: meQuery.queryKey })
  }
}

export function useSignIn() {
  const reset = useResetSession()
  return useMutation({
    gcTime: 0,
    mutationFn: ({ email, password }: { email: string; password: string }) => api.signIn(email, password),
    onSuccess: reset,
  })
}

export function useSignOut() {
  const reset = useResetSession()
  return useMutation({ mutationFn: api.signOut, onSuccess: reset })
}

export function useChangePassword() {
  return useMutation({
    gcTime: 0,
    mutationFn: ({ current, next }: { current: string; next: string }) => api.changePassword(current, next),
  })
}

/**
 * Creates the owner, then signs in as them. Setup is marked done as soon as
 * the account exists, so a failed sign-in lands on the sign-in screen rather
 * than inviting a second setup.
 */
export function useCreateOwner() {
  const client = useQueryClient()
  const reset = useResetSession()
  return useMutation({
    gcTime: 0,
    mutationFn: async (input: SetupInput) => {
      await api.createOwner(input)
      client.setQueryData(setupQuery.queryKey, (state) => state && { ...state, needed: false })
      await api.signIn(input.email, input.password).finally(reset)
    },
  })
}

export const usersQuery = queryOptions({
  queryKey: ["users"],
  queryFn: async () => (await api.listUsers()).users,
})

export function useCreateUser() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: UserInput) => api.createUser(input),
    onSuccess: () => client.invalidateQueries({ queryKey: usersQuery.queryKey }),
  })
}

export function useUpdateUser() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: ({ id, patch }: { id: string; patch: UserPatch }) => api.updateUser(id, patch),
    onSuccess: ({ user }) => {
      client.setQueryData(usersQuery.queryKey, (list) => list?.map((item) => (item.id === user.id ? user : item)))
      return client.invalidateQueries({ queryKey: meQuery.queryKey })
    },
  })
}

export function useDeleteUser() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.deleteUser(id),
    onSuccess: () => client.invalidateQueries({ queryKey: usersQuery.queryKey }),
  })
}

export const devicesQuery = queryOptions({
  queryKey: ["devices"],
  queryFn: async () => (await api.listDevices()).devices,
})

export function useCreateDevice() {
  const client = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (input: DeviceInput) => api.createDevice(input),
    onSuccess: () => client.invalidateQueries({ queryKey: devicesQuery.queryKey }),
  })
}

export function useUpdateDevice() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: DevicePatch }) => api.updateDevice(id, patch),
    onSuccess: ({ device }) =>
      client.setQueryData(devicesQuery.queryKey, (list) => list?.map((item) => (item.id === device.id ? device : item))),
  })
}

export function useDeleteDevice() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.deleteDevice(id),
    onSuccess: () => client.invalidateQueries({ queryKey: devicesQuery.queryKey }),
  })
}
