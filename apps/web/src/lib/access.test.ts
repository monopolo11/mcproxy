import { expect, it } from "vitest"
import { deviceReach, reachableEndpoints, userReach } from "./access"
import type { Profile, Provider, Toolkit } from "./api"

const provider = (id: string, root = false): Provider => ({
  id,
  name: id,
  slug: id,
  createdAt: "",
  transport: { type: "http", url: "https://example.com/mcp" },
  ...(root ? { root: { endpoint: `/mcps/${id}`, tokenIssuedAt: "", createdAt: "", members: [] } } : {}),
})
const profile = (providerId: string, id: string): Profile => ({
  id,
  providerId,
  name: id,
  slug: id,
  authType: "none",
  status: "ready",
  createdAt: "",
  endpoint: `/mcps/${providerId}/${id}`,
})
const providers = [provider("linear", true), provider("notion")]
const profiles = new Map([
  ["linear", [profile("linear", "work"), profile("linear", "home")]],
  ["notion", [profile("notion", "main")]],
])
const toolkits: Toolkit[] = [
  {
    id: "kit",
    name: "Kit",
    slug: "kit",
    endpoint: "/toolkits/kit",
    tokenIssuedAt: "",
    createdAt: "",
    members: [{ profileId: "main", providerId: "notion", prefix: "notion_" }],
  },
]

it("narrows a member's device to its rules and lists only the endpoints that opens", () => {
  const member = userReach({
    role: "member",
    targets: [{ providerId: "linear" }, { providerId: "notion", profileId: "main" }],
  })
  const laptop = deviceReach(member, {
    access: { mode: "rules", targets: [{ providerId: "linear", profileId: "work" }] },
  })
  expect(reachableEndpoints(laptop, providers, profiles, toolkits).map((e) => e.key)).toEqual([
    "root:linear",
    "profile:work",
  ])
  // A rule beyond the owner's grants adds nothing.
  const wide = deviceReach(userReach({ role: "member", targets: [] }), {
    access: { mode: "rules", targets: [{ providerId: "linear" }] },
  })
  expect(reachableEndpoints(wide, providers, profiles, toolkits)).toEqual([])
  expect(
    reachableEndpoints(deviceReach(member, { access: { mode: "owner" } }), providers, profiles, toolkits),
  ).toHaveLength(5)
})
