# Clan HQ — Vercel version with Steam login

The same Clan HQ page as the Claude artifact, running on your own Vercel site.
Players sign in through Steam, and only people an admin lets in can see or change anything.

## What's in here

| Path | What it is |
| --- | --- |
| `clan-hq.html` | The page itself (identical to the Claude artifact). Edit this one. |
| `build.sh` | Wraps `clan-hq.html` into `public/index.html`. Vercel runs it on every deploy. |
| `public/shim.js` | Connects the page to the server, and shows the Steam sign-in / waiting screens. |
| `api/auth/*` | Steam sign-in (Steam OpenID) and sign-out. |
| `api/data.js`, `api/write.js` | Reading and saving clan data, with the same rules as before (your own card only, admins for settings). |
| `api/access.js` | Admin list: who is waiting, who is in, who is admin. |

No npm packages are needed.

## Set it up (about 15 minutes)

### 1. Put the files on GitHub
Unzip this folder, then upload everything in it to your GitHub repository
(on github.com: **Add file → Upload files**, drag in all the files and folders, **Commit changes**).
Keep the folder structure: `api/`, `api/auth/`, `public/` and the files at the top level.

### 2. Create the Vercel project
On vercel.com: **Add New → Project →** pick the repository → **Framework Preset: Other** → **Deploy**.
The first deploy works, but sign-in won't until steps 3–5 are done.

### 3. Add the database
In the Vercel project: **Storage → Create Database → Upstash (Redis)** → free plan → **Connect to project**.
This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) for you.

### 4. Get a Steam Web API key (optional, gives names and avatars)
Go to <https://steamcommunity.com/dev/apikey>, sign in, and enter your Vercel domain
(for example `robrun-clan.vercel.app`). Copy the key.

### 5. Add the settings
In the Vercel project: **Settings → Environment Variables**, add:

| Name | Value |
| --- | --- |
| `SESSION_SECRET` | 40+ random letters and numbers. Mash the keyboard or use a password generator. Never share it. |
| `ADMIN_STEAM_IDS` | Your 17-digit Steam ID. Don't know it? Leave this for now (see step 6). |
| `STEAM_API_KEY` | The key from step 4 (optional). |

Then **Deployments → ⋯ → Redeploy** so the new settings take effect.

### 6. Make yourself the owner
Open your site and **Sign in through Steam**. If you haven't set `ADMIN_STEAM_IDS` yet,
the waiting screen shows your Steam ID. Copy it into `ADMIN_STEAM_IDS`, redeploy, and reload the page.

### 7. Let the clan in
Send the link to your clan. Each player signs in through Steam and lands on a waiting screen.
You'll see them under **Players → Clan access**: press **Let in**. You can also make other players admins there.

## Good to know

- **Data starts empty.** What's in the Claude artifact stays there. It's quick to redo: your card, your squad and group.
- **Updates.** The page checks for changes every 5 seconds while it's open (paused when the tab is hidden).
  This stays well inside Upstash's free plan for a clan of ~20.
- **Who can change what.** Everyone let in can edit their own card, squads, groups, drop-offs, the map and war targets.
  Only admins can change clan settings, the blueprint list and district names, or other players' cards.
- **Changing the page.** Edit `clan-hq.html` and commit; Vercel rebuilds automatically.
- **Signing out** is at the bottom of the menu.

## Discord bot

The bot runs inside this site (`api/discord.js`) and uses the same data, so changes show up on both sides.

- **Boards:** `/board` posts a live Blueprints or Drop-offs board in a channel. It edits itself when anyone changes things on the website or in Discord.
- **Buttons:** Tick mine, Who has it?, Set receiver, I'll take one.
- **Commands:** `/bp <name>`, `/dropoff`, `/link`.
- **Linking:** the first time someone presses a button, they get a private "Link my account" button. It opens the site, and once they're signed in their Discord is linked to their Steam login. Players removed from the clan lose write access from Discord too.

Setup:
1. Create an application at https://discord.com/developers/applications and add a bot.
2. In Vercel, add `DISCORD_APP_ID` (Application ID), `DISCORD_PUBLIC_KEY` (Public Key) and `DISCORD_BOT_TOKEN` (Bot → Reset Token), then redeploy.
3. Signed in as the owner, open `/api/discord?setup=1`. It registers the commands and gives you the "Add bot to server" link.
4. In the developer portal, set **Interactions Endpoint URL** to `https://<your-site>/api/discord`.
5. In Discord, run `/board` in your channel, once for Blueprints and once for Drop-offs, and pin both.
