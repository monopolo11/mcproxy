// Signs into a fresh daemon the way the UI does: claim the owner account from
// the loopback origin, then sign in. Returns the session cookie for requests.
export const owner = { name: "Owner", email: "owner@example.com", password: "owner-password" };

/** Signs in an existing account; returns its `Cookie` header value. */
export async function signIn(url: string, account: { email: string; password: string } = owner) {
  const response = await fetch(url + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { "X-Mcproxy-Request": "1", "Content-Type": "application/json", Origin: url },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (!response.ok) throw new Error(`sign-in failed: ${response.status} ${await response.text()}`);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** Creates the owner on a daemon with no accounts and signs in. */
export async function signInOwner(url: string) {
  const response = await fetch(url + "/api/setup", {
    method: "POST",
    headers: { "X-Mcproxy-Request": "1", "Content-Type": "application/json" },
    body: JSON.stringify(owner),
  });
  if (response.status !== 201) throw new Error(`setup failed: ${response.status} ${await response.text()}`);
  return signIn(url);
}

/**
 * Signs a fresh daemon's owner in, closing the daemon if that fails so a
 * broken sign-in fails the test instead of leaving a listener open.
 */
export async function ownerOf(daemon: { url: string; close(): Promise<void> }, sign = () => signInOwner(daemon.url)) {
  try {
    return await sign();
  } catch (error) {
    await daemon.close();
    throw error;
  }
}
