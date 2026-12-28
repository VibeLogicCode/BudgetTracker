# Installing Budget Tracker

Budget Tracker runs as one Docker container with one SQLite file. There is no cloud account, no
sign-up, and no network traffic at runtime beyond four opt-in exceptions: the optional SimpleFIN
bank sync, notifications, dormant until a channel is configured and then reaching only
`api.telegram.org` and the SMTP relay you enter, and update checks (2026-08-17 spec), dormant
until an admin enables them and then reaching only `api.github.com`, one host and two endpoints,
with no authentication and nothing about the install in the request, and an optional local AI
helper, off until an admin turns it on, which then talks only to a model server on your own
network and never to the internet. Pick your platform below;
each path ends with a URL you can open.

---

## Quick start — prebuilt image (any Docker host, no build)

The fastest way in: no source checkout, no `docker build`, no compiler, no RAM headroom for a
Next.js build. Docker pulls a ready-to-run multi-arch image (linux/amd64 + linux/arm64) from
**GHCR** and starts it — the same pull-only pattern projects like Immich use.

1. Make a project folder (e.g. `budget-tracker`) with a `data` subfolder inside it that the
   container can write to.
2. Save [`install/synology-compose-pull.yml`](install/synology-compose-pull.yml) into that
   folder as `docker-compose.yml`. It works unchanged on Synology Container Manager, QNAP,
   Unraid, TrueNAS SCALE, or any plain Linux/Windows/macOS Docker host — nothing in it is
   Synology-specific.
3. Next to it, create a `.env` file with `WATCHTOWER_TOKEN=<a long random value>` (for example from
   `openssl rand -hex 32`); [`install/synology-pull.env.example`](install/synology-pull.env.example)
   is the template. The project will not start without it.
4. `docker compose up -d`, then open `http://<host>:3000`. The setup page asks for a setup token
   that the app prints once in its log: `docker logs budget-tracker`. Nothing else to configure —
   the app generates its own SECRET_KEY at first boot (see the note under Prerequisites). Want to
   manage the key yourself instead? Uncomment the `SECRET_KEY:` line in the compose file first.

**Updates are driven from inside the app with this path, and start off.** `install/synology-compose-pull.yml`
includes a Watchtower companion container the app can ask to update — but until an admin opens
**Settings -> Advanced -> Updates** and presses **Enable update checks**, this install receives no updates at
all. See "Updating a prebuilt-image install" below for what turning it on does and the
pinned-version alternative.

Pin a specific release instead of always tracking the newest image by changing `:latest` to a
version tag in the compose file's `image:` line, e.g. `ghcr.io/vibelogiccode/budgettracker:1.2.0`.
Doing so opts out of updates entirely — Watchtower only replaces a container when a newer image
lands for the tag it is already running.

> **First image lands with the v1.2.0 tag.** The image is published by
> `.github/workflows/release-image.yml` once the `v1.2.0` tag is pushed — before that, GHCR has
> nothing to pull. Use the build-from-source paths below until then.
>
> **Maintainer note (one-time, manual):** after the workflow's first successful run, GHCR
> packages default to **private**. Go to the package on GitHub → **Package settings** →
> **Change visibility** → **Public**, or `docker pull` fails for everyone but the repo owner.

Prefer to build from source, or want to audit the image yourself first? Every path below still
works exactly as it did before.

---

## Prerequisites

| | Minimum |
|---|---|
| **Architecture** | x86_64 (amd64) or ARM64 (aarch64). 32-bit is not supported. |
| **RAM to run** | ~1 GB free. |
| **RAM to build the image** | ~2 GB free (~4 GB on a Raspberry Pi). Build on a PC and transfer if you are short. |
| **Disk** | ~2 GB for the image, plus your data (a few MB per year of transactions). |
| **Docker** | Engine 20.10.23+ **with the Compose plugin** (`docker compose version` must work). The old standalone `docker-compose` binary is not supported. |
| **Synology** | DSM 7.2+ with **Container Manager** from Package Center. |
| **Windows** | Docker Desktop 4.20+ with the **WSL2** backend, and **hardware virtualization enabled** in the BIOS/UEFI (Intel VT-x, or AMD SVM). The quick start below installs Docker for you and checks virtualization before it does. |
| **macOS** | Docker Desktop 4.20+ (Apple silicon and Intel both work). |
| **Port** | 3000 on the host, or any other port via `--port` / `-Port`. |
| **Browser** | Any current Chrome, Edge, Firefox or Safari, on any device on your network. |

Budget Tracker uses a **SECRET_KEY** — one random string of at least 32 bytes, used to derive
encryption keys for stored TOTP secrets — but you do not need to provide one. If none is set on
first boot, the app generates one itself at `data/secret.key` and reuses it on every start after
that. The Linux, Windows and Synology-over-SSH installers still generate one into `.env` up front,
which is the recommended path for a script-driven install and always takes precedence over the
generated file; provide `SECRET_KEY` yourself only if you want to manage it that way. The
`data/secret.key` file is whitespace-trimmed when read; the `SECRET_KEY` environment variable is
taken verbatim, so stray leading/trailing whitespace in `.env` is significant there.

> **Keep it safe, whichever way it was created.** It is never used directly as a cipher key —
> encryption keys are derived from it. If it is lost or changed, everyone who turned on two-factor
> authentication has to re-enroll their authenticator app. Transactions, budgets, goals and
> passwords are unaffected. `data/secret.key` is deliberately excluded from backup archives (see
> "Keeping backups on a separate NAS" below). Back it up separately once (a password manager entry
> works well), keep it readable only by its owner, and do not store it next to backup archives or
> whole copies of the data folder.

**`WATCHTOWER_URL` and `WATCHTOWER_TOKEN` are optional, and only for the prebuilt-image install.**
`install/synology-compose-pull.yml` sets both for you; a build-from-source install does not need
them and leaves them unset. The token has no default: put your own long random value in a `.env`
file next to the compose file (see `install/synology-pull.env.example`). They are what lets Settings → Advanced → Updates ask Watchtower to update on
request instead of Watchtower polling on its own timer. The Watchtower endpoint sits on the
compose project's private network and is never published to the host, so it is not a further
egress destination beyond the four named above.

**If you restore a backup onto a different machine, the receipt reader may need to re-check
itself.** The app records, per processor family, whether the fast OCR engine runs on that
hardware, keyed to `settings.ocr.engine` and `settings.ocr.engine_probed_version` (the exact
string `<version>/<architecture>` the check was run under, e.g. `1.5.0/arm64`). If you restore
a backup from one machine onto a second machine with a different processor of the same
architecture, and receipt reading then stops working, delete **both** rows — `ocr.engine` and
`ocr.engine_probed_version` — from the `settings` table and upload one receipt; deleting
`ocr.engine` alone is not enough, because the app only re-checks when EITHER row is missing or
the recorded version/architecture no longer matches this install, and a `ocr.engine_probed_version`
left behind from the old machine can still match by coincidence. Once both are gone the app
checks the new machine fresh and records the right answer. This is the one case the automatic
check cannot see for itself.

**If receipt reading stopped working WITHOUT a hardware change** — every receipt fails, or
came back failing right after this version's first receipt — that is a different problem, and
deleting the two rows above will not fix it: the hardware check would simply reconfirm the same
engine, because it is testing whether this CPU can run the fast reader at all, not whether that
reader is working correctly today. Set `OCR_ENGINE=tesseract` (or `onnx`, to force the other
direction) in `.env` or the compose file's `environment:` block, then restart — see the
`OCR_ENGINE` note in `.env.example` and the commented line in the compose files. This value
always wins, whatever the recorded check says and without re-running it, so it is the correct
fix for "the fast reader is on but nothing is being read", not just for the cross-machine case
above. There is no Settings page control for this by design — it is meant for an admin editing
the install's own configuration, not a setting a household member could flip by accident.

---

## Quick start — Linux

```bash
cd budget-tracker
./install/install-linux.sh
```

The script checks Docker, generates a SECRET_KEY into `.env`, creates `./data`, builds the image,
starts the container, waits until `/api/health` answers, and prints your URL. If it never becomes
healthy, the script leaves the container **running** (for you to inspect with `docker compose
logs`) and exits non-zero instead of printing a false success banner — this applies to every
installer (Linux, Synology, Windows) the same way.

Useful variations:

```bash
./install/install-linux.sh --port 8080          # serve on a different host port
./install/install-linux.sh --load bt.tar        # use a prebuilt image instead of building
./install/install-linux.sh --dry-run            # show every action without doing any of it
```

## Quick start — Raspberry Pi

The Linux script covers the Pi; ARM64 is detected automatically. The requirements are stricter:

- **64-bit Raspberry Pi OS** on a **Pi 4 or Pi 5**. The 32-bit OS will not work.
- **2 GB of RAM to run** the app.
- **~4 GB of RAM to build the image on the device** — realistic only on a Pi 5 with 8 GB. On a
  Pi 4, build on a PC and transfer the image instead:

```bash
# on your PC
docker build -t budget-tracker:latest .
docker save budget-tracker:latest -o budget-tracker.tar
scp budget-tracker.tar pi@raspberrypi.local:~/budget-tracker/

# on the Pi
cd ~/budget-tracker
./install/install-linux.sh --load budget-tracker.tar
```

Put `./data` on the SD card only if you have nothing better; an external SSD is kinder to the
card and much faster.

## Quick start — Windows

Two scripts, and which one you want depends on whether you intend to change the code.

### Just run it (recommended)

No repo, no build, nothing to download by hand. Open PowerShell and paste one line:

```powershell
irm https://raw.githubusercontent.com/VibeLogicCode/BudgetTracker/main/install/windows-quickstart.ps1 | iex
```

It checks hardware virtualization, installs Docker Desktop with `winget` if it is missing, pulls
the same prebuilt image the NAS install uses, starts it, waits for the health check, adds a Start
Menu shortcut and opens the browser. The app then starts with Windows, because Docker Desktop does
and the container is marked `restart: unless-stopped`.

`Invoke-Expression` cannot pass parameters, so to give it options, run it as a script block:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/VibeLogicCode/BudgetTracker/main/install/windows-quickstart.ps1))) -Port 8080
```

| Option | What it does |
|---|---|
| `-Port <n>` | Serve on another host port. |
| `-InstallDir <path>` | Where the compose file and `data\` live. Default `%LOCALAPPDATA%\BudgetTracker`. |
| `-Version <tag>` | Pin a release (`-Version 1.51.0`) instead of following `latest`. |
| `-Update` | Pull the newest image and restart. Data is untouched. |
| `-Uninstall` | Stop and remove the containers. Data is kept. |
| `-PurgeData` | With `-Uninstall`, delete the data folder too. Irreversible. |
| `-Force` | Rewrite the compose file even if one is already there. |
| `-DryRun` | Print every action without doing any of them. |

**On a clean machine this is two passes, not one.** Docker Desktop's own installer needs a reboot
and one manual start before the engine answers, and no script can skip that: run the line, let it
install Docker, reboot, start Docker Desktop once, run the line again. On a machine that already
runs Docker Desktop it really is one command.

**If WSL2 is missing**, the script says so and offers the one command that fixes it. Docker
Desktop can be installed, on your PATH and answering `docker --version` while its engine has no
machine to run on — that shows up as `failed to connect to the docker API at
npipe:////./pipe/dockerDesktopLinuxEngine`, and Docker Desktop's own window says "WSL not
installed". In an elevated PowerShell:

```powershell
wsl --install --no-distribution
```

Then restart, start Docker Desktop once, and run the installer again. If you run the installer
itself as Administrator it does this step for you.

**If virtualization is off in the BIOS/UEFI**, the script says so and stops before installing
anything, with the setting named for both Intel and AMD. Docker Desktop runs the app inside a
lightweight VM, so there is no way around that setting — on a locked-down work laptop, run Budget
Tracker on a NAS or another machine instead.

Your data lives in `%LOCALAPPDATA%\BudgetTracker\data`. Back the database up, and keep a separate copy of
`secret.key` (without it everyone using two-factor sign-in has to enroll again; see the note under
Prerequisites for where not to store it).

### Build it from source

For a checkout you intend to modify. Open PowerShell in the project folder:

```powershell
.\install\install-windows.ps1
```

The script checks Docker Desktop and WSL2 (and tells you exactly what to run if either is
missing), then follows the same steps as the Linux installer.

```powershell
.\install\install-windows.ps1 -Port 8080
.\install\install-windows.ps1 -Load .\budget-tracker.tar
.\install\install-windows.ps1 -DryRun
```

## Quick start — macOS

Install Docker Desktop, then use the Linux script — it works unchanged on macOS:

```bash
cd budget-tracker
./install/install-linux.sh
```

## Quick start — Synology

Two paths, pick one:

- **No terminal:** follow [docs/INSTALL-SYNOLOGY.md](docs/INSTALL-SYNOLOGY.md). It is a
  click-by-click Container Manager walkthrough — upload the folder, create a Project, paste
  `install/synology-compose.yml`, start, open the URL. No SECRET_KEY to set.
- **Over SSH:** clone the project onto whichever volume you keep Docker things on (any volume
  works — the app's data lives inside this folder):
  ```bash
  cd /volume2/docker        # or /volume1/docker — wherever you cloned/uploaded it
  git clone https://github.com/VibeLogicCode/BudgetTracker.git
  cd BudgetTracker
  sudo bash install/install-synology.sh
  ```
  (No git on the NAS? Install "Git Server" from Package Center, or download the GitHub ZIP and
  upload it via File Station.)
  Add `--load budget-tracker.tar` if the NAS runs out of memory while building — entry-level
  models usually do.

## Quick start — QNAP, Unraid, TrueNAS SCALE, generic Docker host

Anything with Docker and the Compose plugin works with the Linux script. If your NAS only offers
a compose text box (no shell), copy `install/synology-compose.yml`, change the volume path to
something valid on your system, and start it — no SECRET_KEY to set.

---

## After the install

1. Open the URL the installer printed. You land on the **setup wizard**, which asks for a
   **setup token**. The installer prints it when it finds one; otherwise read it from the app log
   (`docker logs budget-tracker`, or the container's Log in Synology Container Manager). Setting
   `SETUP_TOKEN` (16 characters or more) in `.env` or the compose file replaces the random one.
2. The account you create there is the **administrator**. Creating it also seeds the category
   list and the seven built-in bank file formats.
3. The wizard then offers an optional **"add your bank accounts"** step. Skip it if you like —
   **Settings → Accounts** does the same thing later — but every CSV import has to land in
   an account, so this is the one thing worth doing straight away.
4. **Settings → People** — add the rest of the household with temporary passwords. The app forces
   each of them to pick their own password at first sign-in; until they do, the only pages they
   can reach are that screen and sign-out. An admin changing their password re-arms the same prompt.
5. **Transactions → Add transactions** — drop in a bank CSV, check what was read, import.
6. **Recommended:** put HTTPS in front of it (reverse proxy or Tailscale) and set `TRUST_PROXY=1`
   in `.env`. See the README's transport-security section for why this matters on shared Wi-Fi.
7. **One family per instance.** Budget Tracker is built for a single household: categories, remembered
   rules and the classifier are shared by everyone with an account here, and there is no tenant
   boundary in the database. If friends or extended family want to use it, run them a second container
   with its own `/data` volume and its own `SECRET_KEY` — a compose-file change and no code. Inside one
   household, Settings → People can limit a member to **only their own records**, which is the right
   control for a child's account, not for another family.

---

## Updating a prebuilt-image install

If you installed with the **prebuilt-image quick start** above (`install/synology-compose-pull.yml`),
updates are driven from inside the app, not from a script — and, starting in 1.3.1, **they are off until an admin turns them on.**
Open **Settings -> Advanced -> Updates** and press **Enable update checks**. Once that is on, the app asks
GitHub once a day whether a newer version has been published: bug-fix and feature releases
install themselves, and a major version always asks first, showing exactly what changed before
you approve it.

**If your compose file predates 1.3.1,** it still has Watchtower's old daily poll and needs no
action to keep updating — but moving to the new file is worth doing anyway, since only the new
file lets you see and control updates from Settings → Advanced → Updates. See "Moving to in-app updates
(1.3.1)" in [docs/INSTALL-SYNOLOGY.md](docs/INSTALL-SYNOLOGY.md#updating) for the three-step
migration; the same replace-the-compose-file approach works on any Docker host, not just
Synology.

## Updating a build-from-source install

**This section covers the build-from-source path** (`docker-compose.yml`, the install scripts,
and `update.sh`/`update.ps1`). If you installed with the prebuilt-image quick start above, use the
section above instead.

**Updates are manual.** Nothing schedules them and nothing auto-updates. You run this when you
decide to:

```bash
./install/update.sh          # Linux, macOS, Pi, Synology-over-SSH
```
```powershell
.\install\update.ps1         # Windows
```

Each run does eight things, in order:

1. `git pull --ff-only`, if this folder is a git checkout (skipped with a note otherwise).
2. Refreshes the base image (`docker pull node:22-bookworm-slim`) so OS-level security fixes
   arrive even when the app version has not changed.
3. Runs `npm update` — **patch and minor releases only**, inside the ranges already in the
   lockfile. Major version bumps are never taken automatically; those stay a deliberate,
   reviewed change you make on purpose.
4. Tags the image you are currently running as `budget-tracker:previous`. This is the rollback
   point, captured *before* anything replaces it.
5. Rebuilds.
6. Restarts.
7. Waits for the container to report healthy via `docker inspect` (its own internal
   `/api/health` check) for up to two minutes. This is deliberately **not** a curl to a host
   URL — it works correctly no matter what host port the install used with `--port`.
8. **If it never becomes healthy, rolls back automatically** — restores
   `budget-tracker:previous`, restarts, re-checks health, prints the failing container's logs,
   and exits non-zero so you know it happened.

**`/data` is never touched by any of it, including the rollback.** Your database, backups and
`.env` come through every path unchanged.

**If a rollback happens:** the container is back on the previous image, but any `git pull` or
`npm update` this run performed are still sitting in your working tree — rebuilding from here
would just reproduce the same broken image. Before trying again, discard those changes
(`git checkout -- package.json package-lock.json`, or `git stash`) and investigate the failure
with `docker compose logs budget-tracker`. If `budget-tracker:previous` doesn't exist yet (e.g.
this was the very first build), the updater says so explicitly and leaves the failed update in
place rather than guessing — the same recovery steps apply.

Flags: `--dry-run` (print the whole plan, including the rollback branch, and change nothing),
`--skip-git`, `--no-pull` (skip the base-image refresh), `--no-deps` (skip the dependency
update). On Windows: `-DryRun`, `-SkipGit`, `-NoPull`, `-NoDeps`.

See what it would do before committing to it:

```bash
./install/update.sh --dry-run
```

`./install/install-linux.sh --update` is the simpler entry point when you only want a rebuild
and restart with no dependency or base-image changes.

Synology without SSH: re-upload the source in File Station (leave the `data` folder alone), then
Container Manager → Project → **Build**, then **Start**.

## Uninstalling

```bash
./install/install-linux.sh --uninstall               # removes container + image, KEEPS ./data
./install/install-linux.sh --uninstall --purge-data  # also deletes ./data — irreversible
```
```powershell
.\install\install-windows.ps1 -Uninstall
.\install\install-windows.ps1 -Uninstall -PurgeData
```

## Restoring from a backup

The app writes a nightly archive to `data/backups/budget-YYYY-MM-DD.tar.gz` and keeps the most
recent 14. **Settings → Backups → Download backup now** makes one on demand. Each archive contains
the database (a consistent `VACUUM INTO` snapshot) and every receipt file attached to a warranty —
not just the database. Backups made before the receipts feature shipped are a bare `budget-YYYY-MM-DD.db`
file; both shapes are still listed and still restore.

**Disk space:** each nightly archive holds the database *plus* every receipt file, so the
backups folder costs roughly `retention × (database + all receipts)`. Fourteen nightly copies
of a 300 MB receipt library is about 4 GB. Settings → Backups lists each archive's size and
lets you lower the retention count.

**What is actually in that file, stated plainly.** A backup archive is the complete financial
record of your household — every transaction, every balance, every receipt image — plus the
password hash of every account on this install. Those hashes are strong (argon2id), but a stolen
archive gives an attacker unlimited offline attempts at them, so **store backups somewhere
encrypted**: an encrypted external disk, an encrypted share, or an encrypted cloud folder. Do not
leave one in a downloads folder or e-mail it to yourself.

The archive does **not** contain `data/secret.key`, and that is deliberate. Your Telegram bot token,
SMTP password, SimpleFIN access URL and two-factor secrets are stored encrypted in the database and
are derived from that key, so an archive on its own cannot yield them. The other side of the same
coin: **restoring an archive onto a different machine will not bring those settings back unless you
have the same `data/secret.key` in place — two-factor and connection secrets need the same key.** Everything else — transactions, budgets, receipts, accounts,
passwords — restores normally either way.

**Settings → Backups → Restore** is the normal way to restore a backup — pick a row, tick the box
confirming that current data will be replaced, and click **Restore and restart**. The app
validates the archive completely (magic bytes, the tar entry allow-list, an integrity check of
the database inside it) before it stages anything, then restarts itself and applies the restore
on the way back up, before the database is opened — restoring under a live SQLite connection is
how you corrupt one, which is why the app restarts instead of restoring in place. The page goes
unreachable for about 30 seconds; refresh it after that and Settings → Backups reports whether it
succeeded. The previous database is kept as `data/budget.pre-restore-<timestamp>.db` and, for a
`.tar.gz` restore, the previous receipts as `data/receipts.pre-restore-<timestamp>/` — both are
swept after 30 days by the nightly maintenance job, except that the most recent of each is always
kept.

**If your container has no restart policy, nothing is lost** — the request survives on disk and
is applied automatically the next time the app is started, by hand or otherwise. This install's
`docker-compose.yml` ships `restart: unless-stopped`, so this only matters if you changed that.

A backup made by a *newer* version of Budget Tracker than the one currently installed is refused,
with a written explanation; upgrade first, then restore. Restoring an *older* backup works
normally — migrations run forward automatically on the boot that applies it, which is the same
one-way rule as before: downgrading a running install to an older version is not supported and
never was, since migrations are append-only.

Deleting `-wal`/`-shm` files before writing the restored database is handled for you and is not
optional: SQLite runs in WAL mode and would otherwise replay the old write-ahead log on top of
the database you just restored.

### If the app will not start

Use the bundled `restore-backup` script rather than copying files by hand: it works out which
kind of backup you gave it by looking at the file's contents (not its name), refuses anything it
doesn't recognise, and — for a `.tar.gz` archive — renames any existing `data/receipts/` aside
instead of deleting it, so a mistaken restore is recoverable.

```bash
docker compose down
docker compose run --rm --entrypoint node budget-tracker \
  --experimental-strip-types scripts/restore-backup.ts /data/backups/budget-2026-08-16.tar.gz
docker compose up -d
```

Restoring a v1.0.0 `.db` backup works the same way and only ever replaces `budget.db` — it
never touches `data/receipts/`, since a database-only backup says nothing about which receipt
files should exist. Any warranty whose receipt is missing after a cross-version restore simply
shows a missing-file state in the UI; the script prints how many receipt rows are affected.

## Keeping backups on a separate NAS

A backup that lives on the same disk as the database is not a backup. You can send the nightly
copies to another machine — but only the copies.

**The database itself must stay on local disk.** Do not put `data/budget.db` on an NFS or SMB
mount. SQLite in WAL mode relies on shared memory (`-shm`) and on POSIX advisory locks behaving
correctly; network filesystems implement both inconsistently, and the documented result is a
corrupted database, not a slow one. This is not a performance caveat you can accept — it is a
data-loss one. The same applies to a Synology shared folder mounted from another NAS, to an
iSCSI-mounted-then-reshared volume, and to Docker volumes whose driver is NFS.

**The backups directory is safe to put on a network mount.** `Settings → Backups` writes the
database half with SQLite's `VACUUM INTO`, which produces a complete, standalone,
already-consistent snapshot, packages it together with a copy of every receipt file into a
`.tar.gz`, and only then closes and renames it into place. Nothing keeps the finished archive
open, nothing locks it, and nothing writes to it again — so the usual network-filesystem hazards
do not apply.

**Backup archives are not encrypted, and they now contain photographs of your receipts** —
which carry names, addresses and partial card numbers, on top of the whole transaction
history. If you copy them off the NAS, turn on your backup tool's client-side encryption
(Synology Hyper Backup offers it) and keep the key somewhere other than the NAS.

**`data/secret.key` is deliberately excluded from every backup archive** — it contains only
`budget.db` and `receipts/` — precisely so an offsite copy of your backups can never decrypt
your TOTP secrets, the SMTP password or any Telegram bot token on its own. Those credentials
live inside `budget.db` in encrypted form, exactly like the SimpleFIN access URL, so the
archive itself is safe to copy off-site; it is `secret.key` that must never travel with it.
Back up `data/secret.key` separately, once (a password manager entry works well), keep it
readable only by its owner, and do not store it next to backup archives or whole copies of the
data folder.

### Option A — mount the NAS share at `/data/backups`

Mount the remote share on the host first (`/etc/fstab`, or DSM → Control Panel → Shared Folder),
then add a second volume line so `/data` stays local while `/data/backups` does not:

```yaml
services:
  budget-tracker:
    volumes:
      - ./data:/data                              # database — LOCAL DISK, always
      - /mnt/nas/budget-backups:/data/backups     # backups — network mount is fine
```

Order matters to Docker only in that the more specific path wins; `./data:/data` still holds
`budget.db`. Two things to check after the first night:

- the mount must be writable by UID 1000 (the container runs as `node`). For SMB, mount with
  `uid=1000,gid=1000`; for NFS, make sure the export is not `root_squash`-ing you into nobody.
- if the NAS is unreachable at backup time the backup fails and is logged, and the app keeps
  running normally. That is the intended failure mode — but nothing will tell you, so check
  `Settings → Backups` occasionally.

### Option B — keep everything local and rsync it out

Safer against a flaky mount, and it keeps a local copy as well. Leave `docker-compose.yml`
alone and copy the finished files on a schedule:

```bash
# /etc/cron.d/budget-tracker-offsite  (runs after the app's own nightly backup)
30 3 * * * youruser rsync -a --delete /srv/budget-tracker/data/backups/ nas:/volume1/backups/budget-tracker/
```

`rsync` only ever reads files the backup job has already finished writing, so there is no window
where it can copy a half-written archive. On Synology, **Hyper Backup** pointed at the
`data/backups` folder does the same job with client-side encryption built in — see the encryption
note above for why that is worth turning on.

Whichever option you choose, restore is unchanged: run `restore-backup` against the chosen
artifact using the procedure above.

---

## Troubleshooting FAQ

### "Port is already in use" / the page does not load

Something else owns port 3000. Pick another:

```bash
./install/install-linux.sh --port 8080
```
```powershell
.\install\install-windows.ps1 -Port 8080
```

This writes a `docker-compose.override.yml` mapping your chosen host port to the container's
3000. To see what is holding the port: `sudo lsof -i :3000` (Linux/macOS) or
`netstat -ano | findstr :3000` (Windows).

### Permission errors on `/data` (EACCES, "readonly database", restart loop)

The container runs as uid 1000 and must be able to write the data directory:

```bash
sudo chown -R 1000:1000 ./data
docker compose restart
```

On Synology, make sure the shared folder is not marked read-only and that the `data` folder
inside your project folder (e.g. `/volume2/docker/BudgetTracker/data` — whichever volume you
put it on) exists before the first start.

### I forgot my password

If you forgot your password, reset it from the host with the rescue script — it runs inside the
container and asks for the new password without showing it:

```bash
docker compose exec -it budget-tracker node --experimental-strip-types \
  scripts/reset-admin-password.ts alice
```

Or give it the new password as the first line of standard input (here from a file you delete
afterwards):

```bash
docker compose exec -T budget-tracker node --experimental-strip-types \
  scripts/reset-admin-password.ts alice < new-password.txt
```

It never takes the password on the command line. It sets the new password (10 to 1024
characters), reactivates the account if it was deactivated and says so, signs out every one of
that user's sessions, clears the recorded failed sign-ins (the per-username backoff and any
per-browser counts) so the lockout lifts immediately, and records the reset in the audit log. The reset clears that person's own counts; while the household-wide limit for browsers that have not signed in before is reached, only a browser that has signed in before gets in until it eases (15 minutes). The
password you set works for one sign-in: the person then chooses their own before anything else. A
person whose sign-in an admin withdrew still needs an admin to choose **Activate again** under **Settings →
People** first. Run it with no arguments to see the usage text, or with an unknown name to see the
list of known usernames.

**It does not touch two-factor authentication.** If that account has an authenticator enrolled,
sign-in still asks for a code after the new password. Add `--clear-mfa` when you also need to
remove the enrollment (see the SECRET_KEY section below):

```bash
docker compose exec -it budget-tracker node --experimental-strip-types \
  scripts/reset-admin-password.ts alice --clear-mfa
```

**On a Synology with no SSH,** you do not need a terminal on the NAS at all: **Container Manager
→ Container → `budget-tracker` → Details → Terminal → Create**, which opens a shell *inside* the
running container. Run the command there without the `docker compose exec budget-tracker` prefix;
it asks for the new password the same way:

```bash
node --experimental-strip-types scripts/reset-admin-password.ts alice
```

If another admin is still able to sign in, the easier route is to change the password under **Settings →
People**.

### I forgot / lost my SECRET_KEY

If you forgot your SECRET_KEY — or lost the auto-generated `data/secret.key` — two-factor
authentication and any configured notification channel depend on it. Everything else —
transactions, budgets, goals, passwords — is unaffected.

Each user's TOTP secret, the SMTP password and every Telegram bot token are encrypted with a key
derived from it. Once that key is gone, those secrets can never be decrypted again, so
**no authenticator app can ever produce a code the app will accept** for those accounts, and
`Settings → Email and Telegram` reports "Stored credential could not be read. Re-enter it." for both
channels until they are set up again. A new password alone does not help — the sign-in still
asks for the second factor, and no notification already in the outbox is lost, because those
rows are stored as plaintext.

1. Generate a new one: `openssl rand -base64 48`
2. Put it in `.env` (or the Synology project's environment) and restart.
3. **Recovery codes still work.** They are stored as plain SHA-256 hashes and are *not* derived
   from `SECRET_KEY`, so they survive its loss. If anyone still has an unused recovery code from
   their enrollment, they can sign in with it right now — that is the quickest way back in.
4. Once *any* admin is signed in, clear each stale enrollment from the UI with **Settings → People**
   → **Turn off two-step sign-in**, and each user sets it up again from **Settings → Two-step
   sign-in**.
5. **If every admin is locked out and nobody has a recovery code,** use the rescue script with
   `--clear-mfa`. This is the only path that clears two-factor from outside the app:

   ```bash
   docker compose exec -it budget-tracker node --experimental-strip-types \
     scripts/reset-admin-password.ts alice --clear-mfa
   ```

   It sets the new password, turns `totp_enabled` off, deletes the undecryptable TOTP secret, and
   deletes that user's recovery codes — for **that one user only**. It prints exactly what it
   cleared. Everyone else's enrollment is untouched, so clear those from **Settings → People →
   Turn off two-step sign-in** after signing in. Without `--clear-mfa` the script only resets the password and
   says so: two-factor stays on and the account stays unreachable.

### "Cross-origin request rejected" on every form

The app compares the browser's `Origin` header against the request's `Host` on every change it
makes. A reverse proxy that rewrites `Host` to the container's own name (`localhost:3000`,
`budget-tracker:3000`) breaks that comparison, so every save, sign-in and settings change is
refused even though the page itself loads fine.

Fix it on both sides:

1. In `.env` (or the Synology project's environment), set `TRUST_PROXY=1` and restart. The app
   then honours `X-Forwarded-Host`.
2. Make the proxy actually send the browser's hostname. nginx:
   `proxy_set_header X-Forwarded-Host $host;` (plus `X-Forwarded-Proto $scheme;`). Caddy and
   Synology's built-in reverse proxy send it already. Traefik needs
   `passHostHeader = true` or the same header rule.

Only turn `TRUST_PROXY` on behind a proxy you control — with nothing in front of the container,
any client could forge that header. The app expects exactly one proxy in front of it that appends
the client's address to `X-Forwarded-For` (or sets `X-Real-IP`), and reads the last
`X-Forwarded-For` entry, the one that proxy added. With `TRUST_PROXY=1`, make the app's own port
reachable only from that proxy, not from the rest of the network.

### Two-factor codes are rejected even though they look right

The container's clock has drifted from your phone's. TOTP tolerates ±1 thirty-second step. Check
`docker compose exec budget-tracker date` against your phone, and fix the host clock (NTP) if
they disagree by more than half a minute.

### The container keeps restarting

```bash
docker compose logs --tail 50 budget-tracker
```

The two usual causes are an unwritable `/data` (which also blocks the auto-generated
`data/secret.key`) and a manually-set `SECRET_KEY` shorter than 32 bytes — the app refuses to
start rather than silently accepting either.

### "Could not locate the bindings file" or "invalid ELF header"

The image was built for a different CPU architecture than the one running it. Rebuild on the
target, or build multi-arch:

```bash
docker buildx build --platform linux/amd64,linux/arm64 -t budget-tracker:latest --load .
```

### The healthcheck is red but the site works

The healthcheck runs inside the container against `127.0.0.1:3000`. If you changed the
container's `PORT`, update the healthcheck to match. Changing only the *host* port with
`--port` does not affect it.

### Can I keep the data on my other NAS / an NFS or SMB share?

The **backups** yes, the **database** no. `data/budget.db` must stay on local disk — SQLite's
WAL mode depends on shared memory and POSIX locking that network filesystems get wrong, and the
failure mode is a corrupted database rather than a slow one. `data/backups` is fine on a network
mount, because `VACUUM INTO` writes each snapshot as a complete standalone file and then closes
it. See [Keeping backups on a separate NAS](#keeping-backups-on-a-separate-nas) for a compose
snippet and an rsync alternative.

### The build runs out of memory

Build on a machine with more RAM and transfer the image:

```bash
docker build -t budget-tracker:latest .
docker save budget-tracker:latest -o budget-tracker.tar
# copy the tar over, then on the target:
./install/install-linux.sh --load budget-tracker.tar
```

---

## Manual QA checklist (per platform, after a real install)

The installers are exercised automatically in `--dry-run` mode by the test suite. A full
end-to-end install is verified by hand. Walk this list on each platform you support:

- [ ] Fresh install on an empty folder finishes and prints a URL.
- [ ] That URL loads and redirects to `/setup`.
- [ ] Creating the first account lands on the account step, then Home or Add transactions; `/setup` afterwards redirects to `/login`.
- [ ] `docker compose ps` shows the container as `healthy` within a minute.
- [ ] Importing a bank CSV works end to end and the transactions appear.
- [ ] Restarting the host brings the container back automatically (`restart: unless-stopped`).
- [ ] Running the installer a **second** time changes nothing and does not regenerate `.env`.
- [ ] `--port 8080` serves on 8080 and the old port is free.
- [ ] `--update` preserves all data.
- [ ] `--uninstall` leaves `./data` in place; `--purge-data` removes it.
- [ ] The rescue script resets a password and the user can sign in immediately.
- [ ] A nightly backup file appears under `data/backups/` after 02:00 local time.
