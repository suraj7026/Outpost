# Standalone Outpost browser

The container runs Google Chrome on a persistent profile. The viewer listens on the Docker host's loopback interface. Open it locally or forward the port over SSH. The viewer password is separate from any account you sign in to inside Chrome.

## Start the viewer

Run these commands from this directory. `htpasswd` is available on macOS and in Ubuntu's `apache2-utils` package.

```sh
mkdir -m 700 -p secrets
htpasswd -cB -C 10 secrets/viewer.htpasswd browser
chmod 0444 secrets/viewer.htpasswd
docker compose up --build -d
```

Open [the local viewer](http://127.0.0.1:6080/vnc.html), enter the viewer credentials, and connect. Then sign in to the website in the remote Chrome window as usual. Chrome's built-in password manager is disabled, and websites can retain their sign-in cookies in the profile. The `0444` mode lets UID 10001 read the bcrypt hashes through the Compose mount. Keep the host directory private and do not store plaintext passwords in it. To change a password, run `htpasswd -B -C 10` on the existing file, then recreate the container to remount it and end existing sessions.

On a remote host, run the following from your own computer and then open the same local viewer URL.

```sh
ssh -N -L 6080:127.0.0.1:6080 user@server
```

Set `OUTPOST_VIEWER_PORT` to change the published port and `START_URL` to select an HTTP or HTTPS start page. Keep the published address on loopback.

## Keep an existing profile

Compose uses a named volume by default and retains it across restarts and normal container recreation. If you have a profile from the old bind-mounted setup, stop the old container and back up its profile directory. To reuse it, point `OUTPOST_BROWSER_PROFILE` at that directory and make it writable by container UID and GID 10001. Start just one container with that profile. A profile created in a different OS keyring may require you to sign in again.

The base image is pinned by digest. The Chrome package is pinned by version and architecture-specific SHA-256 from Google's package index. When rotating the package pin, verify both hashes against the signed index. The viewer uses Ubuntu-packaged dependencies.

`chrome-seccomp.json` modifies Playwright's v1.64.1 profile to permit the Chrome zygote's `chroot` inside its user namespace. The container drops all capabilities and retains kernel capability checks. [Upstream profile](https://github.com/microsoft/playwright/blob/v1.64.1/utils/docker/seccomp_profile.json) · [Apache 2.0 license](chrome-seccomp.LICENSE)
