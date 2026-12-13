# Deploying NEXORA CAST on Hostinger (and using GitHub to deploy)

Written 2026-12-10, from this repository as it stands on `main` plus the uncommitted work in the
working tree. Everything under "the app needs" was read from `server/`, `Dockerfile`,
`docker-compose.yml`, `deploy/` and `.github/workflows/ci-cd.yml`.

## 0. What this campus actually uses today

The live server is **Hostinger Web Apps** (a Node.js app Hostinger runs for you), not the shared
`public_html` hosting and not a VPS:

- Address: `https://studious-seagreen-leopard-55.hostingersite.com` — the CMS, the API, the TV player and
  the desktop app all point at this one address. Nothing in daily use points at a laptop IP.
- Entry file: `server/hostinger.cjs` (their runner `require()`s the entry, and `require()` refuses
  top-level `await`, so this thin CommonJS shim does the `import()`), port **5000**.
- On every deploy the panel runs its own `npm install` + `npm run build`, so the JavaScript file names it
  serves never match the ones built on this laptop. To check whether a change is live, search the file the
  site actually serves for a phrase you just added — not for a file name.
- **Read §11 before the next deploy.** It is one environment variable, and without it every deploy logs
  everyone out and asks every TV to pair again.

Sections 1–8 below are the VPS route, kept for when the campus outgrows Web Apps or wants its own domain.

## 1. The short answer about the Business plan

Your plan in the panel (Business, ₹719/mo renewal) is **shared web hosting**: it runs PHP pages and a
MySQL database, and nothing else. This project is not a PHP site. It needs:

| The app needs | Where it comes from | Shared/Business plan |
|---|---|---|
| A Node.js process that stays running 24/7 | `server/index.js` (Express, port 5000) | no |
| A WebSocket connection on the same port (`/ws/cast`) | `server/services/castSignaling.js` | no |
| Its own database server | MariaDB/MySQL, `server/migrations/index.js` | MySQL exists, but no Node to reach it |
| Long requests (video uploads of any size) | `server/config.js` caps default to 0 = unlimited | no |
| Web push + SMTP for lecture reminders | `web-push`, `nodemailer` | no |

So: **the Business plan cannot run this app, even for testing.** The Git deploy button in your panel
only copies files into `public_html` — there is nowhere for the server to run, so the CMS would load and
every request would fail.

What does work: **a Hostinger VPS** (the panel has a VPS section; KVM 2 or better is enough for a campus
of this size — the compose stack is one app container + one MariaDB container). Your existing plan is not
wasted: the domain and the e-mail stay where they are, and Hostinger lets you move the credit when you
switch. Confirm the exact VPS sizes and prices in your panel before buying — I cannot see your account.

If you do not want to pay anything yet: the same setup runs on any always-on campus PC or a Raspberry Pi
(`deploy/raspberry-pi/`), and the TVs reach it over the LAN. Nothing in the app is Hostinger-specific.

## 2. What is already built for you (nothing to invent)

- `Dockerfile` — one image: the API, the built CMS and the TV player on port 5000.
- `docker-compose.yml` — app + MariaDB 11, with the schema auto-loaded and a named volume for uploads.
- `deploy/setup-server.sh` — one run on a fresh Ubuntu/Debian box: Docker, `/opt/nexora`, and a GitHub
  self-hosted runner labelled `nexora`.
- `deploy/deploy.sh` — build + start, health-check `/api/health`, roll back to the previous image if it
  does not come up.
- `.github/workflows/ci-cd.yml` — on every push to `main`: type-check, unit tests, build, then deploy
  through the runner. **Push to GitHub = the server updates itself.**

## 3. First deploy on a VPS (about 20 minutes, once)

SSH into the VPS as root (the panel gives you the IP and the password, and a browser terminal if you
prefer not to install an SSH client).

```bash
# 1. tools
apt update && apt install -y git curl
curl -fsSL https://get.docker.com | sh

# 2. your code, from GitHub
git clone https://github.com/inodkumar750/DYPIU-NEXORA-CAST /opt/nexora-src

# 3. the one-time setup: Docker + /opt/nexora + the GitHub runner
cd /opt/nexora-src/deploy
sudo bash setup-server.sh \
     --repo https://github.com/inodkumar750/DYPIU-NEXORA-CAST \
     --token <PASTE-A-RUNNER-TOKEN> \
     --public-url https://cast.your-domain.example
```

The runner token: GitHub → your repo → **Settings → Actions → Runners → New self-hosted runner**
(Linux). It is valid for about an hour, and the script is safe to re-run.

Then create `/opt/nexora/.env` (section 4) and start it:

```bash
cd /opt/nexora-src && bash deploy/deploy.sh
curl -s http://127.0.0.1:5000/api/health      # {"status":"healthy",...}
```

After that, day-to-day updates are: `git commit`, `git push origin main`. Watch it happen in
**Actions** in GitHub. To deploy by hand instead: `ssh` in and run `bash deploy/deploy.sh`.

## 4. `/opt/nexora/.env` — the values the stack actually reads

Names below are exactly as `server/config.js`, `server/db.js` and `docker-compose.yml` read them.
`DB_PASSWORD` and `CAMPUSCAST_AUTH_SECRET` have no defaults and the compose file refuses to start
without them. Keep this file readable by root only; never commit it.

Set `CAMPUSCAST_AUTH_SECRET` wherever the app runs, including hPanel → **Web Apps**, where the same
names go in the environment list. Without it the server writes `server/.auth-secret` and a redeploy
rebuilds the app directory without that file, so every deploy gets a fresh secret: everyone is logged
out, and every TV's device key — a signature made with that secret — stops verifying on the same
second. A display can recover from a stale key now (it is given a fresh code and a fresh key when the
teacher adopts it), but the logout happens on each deploy until the secret is set in the environment.

```ini
# database (compose starts MariaDB itself, so DB_HOST stays "db")
DB_PASSWORD=<a long password you make up>
DB_NAME=campuscast_db          # compose creates this name
DB_USER=root
DB_HOST=db
DB_PORT=3306

# required: signs the login cookies. Generate:  openssl rand -hex 32
CAMPUSCAST_AUTH_SECRET=<64 hex characters>

# what the CMS listens on for the outside world
APP_PORT=5000

# full public address, no trailing slash — e-mails, QR pairing codes and the TV links are built from it
CAMPUSCAST_PUBLIC_URL=https://cast.your-domain.example
CAMPUSCAST_TIMEZONE=Asia/Kolkata

# screen pairing: 0 = a TV joining with its Screen ID is accepted (how it works now),
# 1 = the TV must also present a device key (turn this on once you go public)
CAMPUSCAST_REQUIRE_DEVICE_KEY=0

# first admin account password, only used when the admin row is created
CAMPUSCAST_BOOTSTRAP_PASSWORD=<initial password, change it after the first login>

# ICE servers for the picture path. A public STUN server is used automatically if you set nothing;
# set your own, or 'none' to go back to LAN-only discovery (only correct when laptop and TV are on
# the same subnet with no filtering between them).
CAMPUSCAST_CAST_STUN_URL=stun:stun.l.google.com:19302
# optional TURN relay (coturn on a VPS) — only needed when the campus blocks peer-to-peer outright.
# Set all three together; leaving them empty changes nothing.
CAMPUSCAST_CAST_TURN_URL=
CAMPUSCAST_CAST_TURN_USER=
CAMPUSCAST_CAST_TURN_CREDENTIAL=

# lecture reminders by e-mail (leave blank to keep the in-app reminder instead)
SMTP_HOST=  SMTP_PORT=587  SMTP_USER=  SMTP_PASS=  SMTP_FROM=  SMTP_SECURE=false
CAMPUSCAST_ADMIN_EMAIL=it@your-domain.example
UNISYNC_URL=                      # empty hides the college-events panel on the TV home screen
```

## 5. HTTPS is not optional here

Two things in this app only work on a secure page:

- **Screen sharing** (`getDisplayMedia`) — a browser refuses it on a plain `http://<ip>` page. Locally it
  works because the desktop app opens `http://127.0.0.1:…`, and `127.0.0.1` counts as secure. Over the
  internet there is no such shortcut: you need `https://`.
- **Browser push notifications** for the lecture reminders.

On a VPS you add it yourself, in front of port 5000. The shortest version is Caddy, which gets and
renews the certificate on its own:

```bash
apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```
cast.your-domain.example {
    reverse_proxy 127.0.0.1:5000
}
```

`systemctl reload caddy`. A reverse proxy passes WebSocket upgrades through, so `/ws/cast` keeps
working. Then point your domain's **A record** at the VPS IP (in the DNS section of the panel), and open
only ports 22, 80 and 443 in the panel's firewall — 5000 stays internal.

## 6. Moving what you already have onto it

The server on this laptop keeps creating real data (users, screens, classrooms, timetable, cast
history) in the local database, and uploads go to `server/uploads`. Both are just files, so:

```bash
# on this machine — take the data out (XAMPP's mysql client, database dypiu_nexora_cast)
/c/xampp/mysql/bin/mysqldump.exe -uroot dypiu_nexora_cast > nexora-data.sql
# upload both this file and the current uploads folder
scp nexora-data.sql root@<VPS-IP>:/tmp/
scp -r server/uploads root@<VPS-IP>:/opt/nexora/uploads-host/

# on the VPS — put them in
docker exec -i nexora-db-1 mariadb -uroot -p"$DB_PASSWORD" campuscast_db < /tmp/nexora-data.sql
docker cp /opt/nexora/uploads-host/. nexora-app-1:/app/server/uploads/
```

Container names come from `docker compose -p nexora ps` — check them first with that command.
`server/migrations/index.js` runs at startup and only adds what is missing, so an older dump is brought
up to the current shape by itself. Log in once afterwards and change every initial password.

## 7. What a real server fixes — and what it will not

**Fixed by deploying:** the database no longer disappears when XAMPP is off; the TV and other laptops can
reach the same address instead of `127.0.0.1`; HTTPS makes screen sharing work in a plain browser tab;
upload limits and the laptop having to stay switched on stop being your problem; a push to GitHub updates
the campus without anyone touching the server.

**Not fixed by deploying:** the things that are code, not hosting. WebRTC path setup, the TV-side
autoplay "Play on this TV" panel, classroom/display registration (`casting_enabled`, Screen ID, the
classroom a screen is filed under), and the Faculty Portal lecture list all behave the same on any server
— if a screen is switched off for casting in Screen Registration, it stays refusing the cast in the cloud.
Do not deploy to make a flicker go away.

**One thing to plan for:** the picture prefers to go laptop → TV directly, which stays fast even with the
server abroad. Whether that is possible is decided by the network between the two, not by this app: on a
campus where the TVs and the laptops are on different subnets and the routing between them drops the
peer-to-peer packets, the direct path never forms. The app then falls back on its own and sends the
picture through the server (the portal says "Relaying through the server" when that happens), which works
everywhere and costs about half a second.

A public STUN server is on by default, which is what lets the two ends find each other across those
subnets. If a room still ends up on the server route after this, the network between the two VLANs is
blocking the traffic and the fix is on the network side (allow UDP between the faculty and classroom
VLANs) or a TURN relay — coturn on a VPS, a second service to run, supplied to this app through
`CAMPUSCAST_CAST_TURN_URL` / `_USER` / `_CREDENTIAL`. Turning it on is not required for casting to work.

## 8. After the first deploy, on the TV and the desktop app

- Every TV: open the player page from the new address (`https://…/?screen=<Screen ID>`) or put the new
  address into the Android TV app / LG webOS app settings. The Screen IDs themselves do not change, so no
  screen needs re-registering.
- Desktop app: it was built with this laptop's LAN address baked in. Rebuild it pointing at the public
  address (`build.ps1 -Server https://cast.your-domain.example`) and reinstall it on the faculty laptops.
- If you set `CAMPUSCAST_REQUIRE_DEVICE_KEY=1`, each TV must then present its device key — do that only
  once the address is public and you have handed the keys out.

## 9. GitHub is what deploys

Nothing reaches the campus until it is committed and pushed to `main` — on Web Apps the panel pulls the
repository (or you press **Redeploy** in it), and on a VPS the GitHub Actions workflow does the same through
the self-hosted runner. Work sitting in this working tree is work nobody else can see, so it is committed in
readable pieces and pushed as it is finished.

- Repository: `github.com/inodkumar750/DYPIU-NEXORA-CAST`, branch `main` — the same repository the Web Apps
  application in the panel is pointed at.
- `dist/` is committed on purpose: it is what a plain `git pull` server serves. Web Apps rebuilds it anyway.
- The CI workflow (`.github/workflows/ci-cd.yml`) type-checks and runs the unit tests on every push; a red
  check means the deploy step did not run.

## 10. Acceptance checklist for a finished deploy

1. `curl http://127.0.0.1:5000/api/health` on the server answers `healthy`.
2. `https://<your address>/` opens the CMS login on a phone on mobile data (proves it is not LAN-only).
3. Login works, Media Library upload of a large file succeeds and survives a re-deploy (uploads volume).
4. A TV player page shows its Screen ID and goes **Online**; Screen Registration shows it Online too.
5. A faculty account sees today's lectures, starts a cast, and the TV shows the picture within seconds.
6. Cast History records the session; the TV returns to signage on Stop.
7. Push a branch to GitHub → Actions goes green → the server rebuilds and the change is visible.
8. Reboot the VPS: `restart: unless-stopped` brings MariaDB then the app back with no login.

## 11. The one setting that keeps the TVs paired: `CAMPUSCAST_AUTH_SECRET`

`server/config.js` needs a signing secret and takes it from, in this order: the `CAMPUSCAST_AUTH_SECRET`
environment variable, then a file `server/.auth-secret`, and if neither exists it makes a new random one.
That last case is what happens on a deploy: the app directory is rebuilt from the repository, so the file
is not there any more, and the process picks a **different secret every time**.

That secret signs two things, so a renewed secret breaks both in the same second the deploy lands:

1. **Login cookies** — everyone signed in is logged out.
2. **Every TV's device key** (`deviceKeyFor(id)` is an HMAC of the Screen id made with this secret). The
   key each TV holds stops verifying, so the TV shows a fresh pairing code and waits for someone to type it.

The TV is not broken and nothing is lost when that happens: the code it shows belongs to its own Screen id,
so adopting that code hands the same screen a new working key. The Screen id, its classroom filing and its
history all stay as they were. But it has to be done **once per TV**, on every deploy, until the variable is
set — which is the actual reason to set it.

### Setting it (once, about two minutes)

1. Make a value. On this laptop, in the project folder:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   (On a Linux box: `openssl rand -hex 32`.) It prints 64 characters. Under 16 characters is ignored.

2. Open hPanel → **Websites → this website → Web Apps** and open the settings/deploy screen for the NEXORA
   application — the same screen where the `DB_HOST` / `DB_USER` / `DB_PASSWORD` values were already put
   (the panel's Database setting stays **None**; the MySQL created under **hPanel → MySQL** is handed to the
   app through those variables, and the app host there is `localhost`). Add one more entry there:

   | Name | Value |
   |---|---|
   | `CAMPUSCAST_AUTH_SECRET` | the 64 characters from step 1 |

   Keep the value private — it is a password. It is not in the repository and must never be committed.

3. Save and **redeploy/restart** the application, so the process picks the variable up.

4. **Expect one pairing per TV after this particular deploy.** Installing a fixed secret is itself a change
   of secret, so each powered-on TV shows a code once. Type each code in the CMS (**Screen Management → Pair
   a display**) or in the Faculty Portal's pairing box. After that the keys are permanent: a redeploy, a TV
   restart and a campus power cut all leave the TVs paired, and no code is ever asked for again.

   Do step 4 at a time you can stand by the TVs for five minutes — not two minutes before a lecture.

### Proof it is set

- The application log stops printing `Generated a new random session secret` / `CAMPUSCAST_AUTH_SECRET is
  not set`, and says nothing about the secret at all.
- Redeploy from the panel while signed in: the CMS stays signed in afterwards, and the TVs stay **Online**
  with no code on the wall. Before the fix, both of those failed on every deploy.

`CAMPUSCAST_REQUIRE_DEVICE_KEY=1` (section 4) only makes sense after this: enforcing the key while the
secret keeps changing guarantees every TV is refused.

## 12. A classroom nobody has to touch: no remote, no menu, no choosing

Goal: the room is switched on (one switch, or the faculty walks in and the TV is already there) and the
display is **ready to receive a cast**, with nothing to pick on the TV itself. That is how the campus should
run, and most of it is already built. Three separate things make it up — the app, the TV's own two settings,
and the projector.

### The app starts itself (already in the builds)

| Display | What runs on it | What happens when it is powered on |
|---|---|---|
| Android TV / Android box or stick | the NEXORA TV app (`android-tv-app/`) | `BootReceiver` fires on `BOOT_COMPLETED` / `LOCKED_BOOT_COMPLETED` / `QUICKBOOT_POWERON` and starts the player again by itself, as long as **Launch on startup** was ticked at setup (it is ticked by default) and the server address was saved once. `AutoLaunchService` keeps it up and brings it back if the launcher pushes it away. |
| LG webOS TV | the DYPIU OS loader (`webos-app/`) | It is installed as the TV's **home** app (Home Chooser picks it), so the TV boots into DYPIU OS: boot video → home screen → signage after the idle time. See `webos-app/PROVISIONING.md`. |
| Plain consumer TV, no app possible | a stick or mini-PC on its HDMI | Same as the first row, on the stick. The TV itself only has to be on the right input (next subsection). |
| Projector | nothing at all | A projector has no app and no menu to choose from: it shows the HDMI it is fed. See "The projector" below. |

Two one-time choices make the Android route fully hands-off:

1. **Make it the Home app.** The manifest carries `KioskHomeAlias` with `category.HOME`, so on the box's own
   "Default home app" / "Startup app" setting you can name NEXORA. Then a boot, and the HOME key, both land on
   the player instead of the vendor's launcher — nothing to select, ever.
2. **Grant usage access once** (`adb shell appops set <package> GET_USAGE_STATS allow`) if you want the
   home-watch to keep pulling the TV back after something else comes to the front. Without it the app says
   `home watch OFF: usage access not granted` on its own status line, and everything else still works.

After the first pairing there is nothing to press again: an unpaired TV opens straight onto its pairing code,
a paired one straight onto the campus home/signage screen. §11 is what keeps that true after a deploy.

### The two settings that are the TV's, not the app's

These are the only reasons a room still needs a remote, and both are one-time settings on the TV. Brand wording
differs — look for the nearest name, and check it on the set you actually have (I cannot see these menus).

1. **Power.** Consumer TVs almost always go back to *standby* after a power cut, so a switched socket alone
   will not wake the screen. Use whichever applies:
   - **HDMI-CEC** — names: *Anynet+* (Samsung), *SimLink / Simplink* (LG), *BRAVIA Sync* (Sony), *EasyLink*
     (Philips), *System Audio Control / Device power on*. Turn it on and allow the connected device to switch
     the TV on: the box/mini-PC waking up brings the screen up with it.
   - **AC Power On / Power On after Power Failure** on commercial and signage displays — set it to *On* and the
     screen boots by itself the moment the socket is live. This is the setting that makes a wall switch or a
     timer enough for a whole floor.
2. **Input.** So the TV opens on the right HDMI instead of "Live TV":
   - **Input / Source auto-switch** (switch to the HDMI that starts sending a signal), or
   - **Input lock / Last used input** so it returns to the same HDMI every time, or
   - on hospitality/professional sets, a **fixed boot source** (boot straight into HDMI 2). This is the cleanest
     answer for a classroom and is worth asking the vendor about when a floor is being fitted.

### The projector

A projector is the easiest one to keep remote-free, because there is nothing on it to choose: it displays the
HDMI cable. So put the player on the machine that feeds that cable — a mini-PC or the classroom PC, always on,
opening the kiosk player page (`/tv?kiosk=1`) at startup — and set on the projector:
**Source Auto Select → off/locked** to its HDMI input, and **Auto Power On / Power On by Signal** so it lights
up when the PC wakes. Then the projector is ready the moment the PC is, and the cast appears without anyone
touching it. The display row in Screen Management still needs its own registration and *casting enabled*, or
the cast skips it with the reason "cannot receive casting right now".

### The one remaining wait (LG home screens)

While the DYPIU OS home screen is up, the signage player is deliberately unloaded (that is the lag fix), so a
cast that starts at that moment is picked up when the home screen next falls back to signage — the idle time,
2 minutes by default — instead of in the same second. A TV already sitting on signage, and every Android
player, take the cast immediately. Making an incoming cast pull an LG off its home screen at once needs the
loader to watch for it while the home screen is up; that is a small change to `webos-app/app/index.html` plus a
"does this screen have a cast starting" check on the server, and is not done yet.
