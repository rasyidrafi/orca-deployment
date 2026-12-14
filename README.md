# Orca web deployment

The localhost proxy serves Orca's web assets through Cloudflare Tunnel. The
browser connects separately to the runtime over Tailscale WSS. Keep the
tunnel pointed at 127.0.0.1:6768, and keep the runtime private.

The proxy adds install metadata and overlay CSS to the upstream HTML.
Chrome and Edge can install the site from the address bar. Use the title
bar toggle to show or hide browser chrome. The page follows the device
color scheme. The manifest supplies a light fallback during startup.

Deploy to the existing user service from this checkout:

```sh
install -d ~/.local/bin/pwa
install -m 644 proxy/pwa/* ~/.local/bin/pwa/
install -m 755 proxy/orca-web-static-proxy.py ~/.local/bin/
systemctl --user restart orca-web-static.service
```

The orca submodule tracks upstream source for reference. Updating the
runtime is separate. After updates, check the manifest link, installation,
pairing screen, and connected title bar. The icons are resized from
orca/resources/app-icons/orca-blue.png.

The proxy remaps versioned Orca 1.4.310 modules for web host selection.
It removes the desktop-local entry from session history and shared pickers,
and shows the paired server once in New Bot while retaining its internal
local route for imports. Check these menus after upgrades. New chunk names
load upstream behavior until the patches are updated.
