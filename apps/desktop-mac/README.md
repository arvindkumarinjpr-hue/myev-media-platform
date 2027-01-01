# MYEV Media for macOS

A small native Mac app (Swift + WKWebView) that opens the MYEV Media web
app in its own window. It adds no features of its own: everything you can
do in the browser you can do here, including linking WordPress sites,
YouTube channels, Facebook Pages and Instagram accounts under
**Publishing → Accounts**.

## Build and run

Needs only the Xcode Command Line Tools (`xcode-select --install`).

```bash
./build.sh
```

```bash
open "dist/MYEV Media.app"
```

`./build.sh universal` also builds an Intel slice (not tested on an Intel Mac).

## Smoke test

Loads the server's first page, checks the navigation rules, and writes
`result.json` plus a `page.png` snapshot. Signs in to nothing.

```bash
"dist/MYEV Media.app/Contents/MacOS/MYEVMedia" --self-test /tmp/myev-selftest
```

## How it behaves

- **Server.** `https://staging.myevmedia.com` by default. Change it under
  *MYEV Media → Server…* (⌘,). Only a plain `https://` origin is accepted.
- **Session.** The web view stays on the server's own origin, so the
  httpOnly session cookies and the server's same-origin check on
  state-changing requests work exactly as in a browser. Cookies persist
  between launches.
- **Workspace.** After sign-in or launch the app opens the workspace you
  last used instead of the workspace list. *View → Switch Workspace…*
  shows the list.
- **Everything else opens in your default browser**, never in the app:
  see `Sources/NavigationPolicy.swift`.
- **Connecting YouTube / Facebook / Instagram.** The provider's consent
  page opens in your default browser (Google does not allow sign-in inside
  embedded web views). The server completes the link from its own callback.
  The browser then lands on the web app, where you may see its sign-in
  page because the browser has no MYEV session; the link is already done.
  Switch back to the app and the accounts list reloads.

## Server-side requirements for linking

The app cannot make these true; the server must be configured:

- `YOUTUBE_OAUTH_*` / `META_*` set on the API (`apps/api/.env.example`).
- The public host must deliver
  `/api/v1/publishing/oauth/{youtube,meta}/callback` to the API.

## Distribution

The build is ad-hoc signed: it runs on the Mac that built it. Sharing it
with other people needs an Apple Developer ID certificate, a hardened-runtime
signature and notarisation. None of that is set up yet.
