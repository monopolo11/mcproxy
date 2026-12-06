import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { RouterProvider } from "@tanstack/react-router"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { ApiError } from "@/lib/api"
import { router } from "./router"
import "./styles.css"

/** A 401 anywhere but `me` means the session ended; refetching `me` shows sign-in. */
const onError = (error: unknown, key?: readonly unknown[]) => {
  if (error instanceof ApiError && error.code === "unauthenticated" && key?.[0] !== "me")
    void queryClient.invalidateQueries({ queryKey: ["me"] })
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (error, query) => onError(error, query.queryKey) }),
  mutationCache: new MutationCache({ onError: (error) => onError(error) }),
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      // Client errors are definitive; only retry an unreachable daemon.
      retry: (count, error) => error instanceof ApiError && error.status !== 0 && error.status < 500 ? false : count < 2,
    },
  },
})

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root element")

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
)
