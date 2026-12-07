# Opening Donut Royale on Mobile & PC (`donutroyale.com`)

Your Donut Royale project is now fully configured for **mobile browsers (iOS Safari / Android Chrome)**, **installable Home-Screen PWA mode**, **PC browsers**, and **custom domain hosting (`donutroyale.com`)** with automatic disk database persistence (`data/donutroyale-db.json`).

---

## 1. Open It Right Now (Mobile & PC)
1. Click the **`🌐 donutroyale.com`** pill in the top bar of the live preview (or click **Open in new tab** in the preview header).
2. Scan the **live QR Code** inside the Domain modal with your phone camera (iPhone or Android), or copy the live `https://...` URL and paste it into any browser!
3. On iPhone Safari (`Share -> Add to Home Screen`) or Android Chrome (`Menu -> Install App`), Donut Royale installs with its custom Crown-Donut icon and launches fullscreen like a native app.

---

## 2. Get a Free Permanent 24/7 Subdomain ($0 — Takes ~2 Minutes)
If you want a permanent 24/7 link like **`https://donutroyale.onrender.com`** or **`https://donutroyale.up.railway.app`** without buying a `.com`:

### Option A: Render.com (Free Tier — Uses Included `render.yaml`)
1. Download/push this workspace folder (`package.json`, `server.js`, `index.html`, `render.yaml`, `bot/`) to a GitHub repository.
2. Go to [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint** (or **Web Service**).
3. Select your repo and name the service **`donutroyale`**.
4. Render automatically runs `node server.js` and gives you:
   - **`https://donutroyale.onrender.com`** (works 24/7 on every phone & PC with free HTTPS!).

### Option B: Railway.app (Uses Included `railway.json`)
1. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo**.
2. Go to **Settings → Networking → Generate Domain** and type **`donutroyale`**.
3. Your live site opens at **`https://donutroyale.up.railway.app`**.

---

## 3. Connect Your Own Custom Domain (`donutroyale.com` or `donutroyale.gg`)
Real `.com` / `.gg` domains are registered through a domain registrar (~$9–$10/yr on **Cloudflare Registrar**, **Porkbun**, or **Namecheap**). Once you register `donutroyale.com` (or any available name like `playdonutroyale.com` / `donutroyale.gg`):

1. In **Render** or **Railway**, open **Settings → Custom Domains** and add:
   - `donutroyale.com`
   - `www.donutroyale.com`
2. Open your domain's **DNS Settings** (e.g., Cloudflare DNS) and add these 2 records:

| Type | Name / Host | Target / Value | Proxy Status |
| :--- | :--- | :--- | :--- |
| **`A`** | `@` | `216.24.57.1` *(or the IP shown by your host)* | DNS Only ( or Proxied with SSL = Full ) |
| **`CNAME`** | `www` | `donutroyale.onrender.com` *(or your Railway target)* | DNS Only |

3. Wait 1–3 minutes — automatic Let's Encrypt SSL activates and **`https://donutroyale.com`** opens in every mobile & PC browser worldwide!
4. If you also run the DonutSMP Cashier Bot (`bot/donut-bot.js`) on your PC or VPS, set `API_URL=https://donutroyale.com` in `bot/.env` so in-game `/pay` deposits credit your live website automatically.

---

## 4. Self-Hosting on a VPS (Optional — Uses Included `Caddyfile` or `Dockerfile`)
If you have an Ubuntu/Debian VPS where you run both the website and the Mineflayer bot:
```bash
# Start Donut Royale server (persists data in ./data/donutroyale-db.json)
PORT=8000 PUBLIC_DOMAIN=donutroyale.com node server.js

# Start Caddy for automatic HTTPS on donutroyale.com
sudo caddy run --config Caddyfile
```
