# Google sign-in (OAuth client)

Customers can sign in with Google. auth-service (Better Auth) does the OAuth exchange; it needs a Google OAuth
**Web application** client. You create it once and add the production URLs after the CloudFront distribution exists.

## Before you start

- A Google account to own the Google Cloud project (it doesn't have to be a tester).
- The local URL, `http://localhost:3000`. The production URL, `https://dXXXX.cloudfront.net`, comes from the
  CloudFormation stack outputs later ([deploy.md](deploy.md)).

The console moves things around now and then; the current names are below, with the older ones in brackets.

## 1. Project and branding

1. Open https://console.cloud.google.com/ and create a project, for example **NextShop**.
2. Go to **Google Auth Platform** (older: APIs & Services → OAuth consent screen) and click **Get started**.
3. **App information:** app name `NextShop`, user support email (yours).
4. **Audience:** **External**.
5. **Contact information:** your email. Agree to the policy and **Create**.

NextShop requests only the basic scopes (`openid`, `email`, `profile`), so the app needs no Google verification.

## 2. The Web client

**Google Auth Platform → Clients → Create client** (older: Credentials → Create credentials → OAuth client ID):

| Field | Value |
|---|---|
| Application type | **Web application** |
| Name | `NextShop web` |
| Authorized JavaScript origins | `http://localhost:3000` |
| Authorized redirect URIs | `http://localhost:3000/api/auth/callback/google` |

Click **Create** and copy the **Client ID** and **Client secret**. Newer consoles show the secret only once, so keep it
somewhere safe (a password manager) until it's stored below.

URIs must match exactly: scheme, host, port and path, with no trailing slash. The gateway origin is the one that
counts, never `:4000`, because Better Auth's `baseURL` is `PUBLIC_URL`.

## 3. Use it locally

In `services/auth-service/.env`:

```sh
GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...
CUSTOMER_EMAIL_ALLOWLIST=you@gmail.com,friend@example.com
```

Restart `npm run dev`, open http://localhost:3000/login and choose Google. Without the two Google variables, the
provider is switched off and the button says "not configured". Set both or neither: auth-service refuses to start with
only one.

## 4. Add production (after the stack exists)

When the CloudFormation stack is up, take the CloudFront domain from its outputs (`dXXXX.cloudfront.net`):

1. **Google Auth Platform → Branding → Authorized domains → Add domain**: `dXXXX.cloudfront.net`, the full
   distribution host name. Do this first; the console won't save a redirect URI on a domain that isn't authorised.
   `cloudfront.net` is on the public suffix list, so Google treats your distribution's name as a domain of its own; you
   can't (and shouldn't) authorise all of `cloudfront.net`.
2. Edit the same client and add:

   | Field | Add |
   |---|---|
   | Authorized JavaScript origins | `https://dXXXX.cloudfront.net` |
   | Authorized redirect URIs | `https://dXXXX.cloudfront.net/api/auth/callback/google` |

Keep the localhost entries: one client serves both environments. Changes can take a few minutes to apply.

The production client ID and secret go into SSM Parameter Store through `aws/cloudshell-secrets.sh` (never into the
repo or the stack); once you give it a client ID, it requires the secret too. See [deploy.md](deploy.md). To change
them later, follow [Rotating the client secret](#rotating-the-client-secret).

## Who can sign in: the allowlist, not Google

Leave the publishing status at **Testing**; it's fine for 4–5 people. But don't treat Testing mode as an access gate:
for an app that asks only for the basic scopes, Google doesn't enforce the test-user list, so any Google account can get
through the consent screen. Even where Google does show its test-user check, treat it as a convenience, not a security
boundary.

NextShop's gate is **`CUSTOMER_EMAIL_ALLOWLIST`** in auth-service. Better Auth's `validateUserInfo` hook rejects every
sign-up (Google or email) and every returning Google sign-in whose email isn't on the list, with the code
`not_invited`. `/login` then shows "NextShop is invite-only right now." Admin accounts come only from the
`create-admin` CLI, which bypasses the list.

To let someone in, add their email to the list (locally in `.env`, in production with the steps in
[runbooks.md](runbooks.md#let-a-customer-in)).

## Account linking is off

Each email is either a Google account or a password account, never both. If someone registered with a password and
then tries Google with the same email, sign-in fails and `/login` shows "That email uses a password — sign in with
email instead." This also means a Google login can never attach itself to an admin (password) account. So don't use a
tester's Google email for an admin.

## Troubleshooting

| What you see | Fix |
|---|---|
| Google: `Error 400: redirect_uri_mismatch` | The redirect URI isn't on the client exactly. Compare it with the `redirect_uri` parameter in the failing Google URL. |
| Google: `origin_mismatch` | Add the JavaScript origin (no path, no trailing slash). |
| The console won't save the production URI ("must be added to the authorized domains list") | Add `dXXXX.cloudfront.net` under **Branding → Authorized domains** first. |
| `/login`: "NextShop is invite-only right now." | The email isn't on `CUSTOMER_EMAIL_ALLOWLIST`. |
| `/login`: "That email uses a password — sign in with email instead." | Expected: that email is a password account. |
| The button says "not configured" | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` aren't in auth-service's env. Locally, add both to `.env` and restart `npm run dev`. In production a restart isn't enough: store both with `bash cloudshell-secrets.sh --overwrite`, run sync-host, then recreate auth-service ([runbooks.md](runbooks.md#rotate-the-google-client-secret)). Its startup log line `auth-service listening` then shows `"google":true`. |
| Signed in at Google but back on `/login` with an error | Read auth-service's log (in production, `dc logs --tail 100 auth-service` in a host shell: [runbooks.md](runbooks.md#open-a-shell-on-the-host)); state or cookie errors usually mean the site was opened on a different origin than `PUBLIC_URL`. |

## Rotating the client secret

1. In the client, choose **Add secret**. Google keeps both secrets valid.
2. Give auth-service the new secret:
   - **Locally:** `GOOGLE_CLIENT_SECRET` in `services/auth-service/.env`, then restart `npm run dev`.
   - **In production:** updating the SSM parameter changes nothing by itself, and neither does a restart. Store the
     secret with `bash cloudshell-secrets.sh --overwrite`, run sync-host (it re-renders
     `/srv/nextshop/env/auth-service.env`), then recreate auth-service so it reads the new file. The exact steps are in
     [runbooks.md](runbooks.md#rotate-the-google-client-secret).
3. **Disable** (don't delete) the old secret, wait a few minutes, and sign in with Google. If that works, auth-service
   is using the new secret: delete the old one. If it fails, enable the old secret again and go through step 2.

The same production steps apply to any change of the Google values, such as adding the client after launch.
