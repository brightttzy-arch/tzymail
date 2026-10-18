# Setup

Environment variables (Render → Environment):

| Name | Value |
|---|---|
| GMAIL_USER | the Gmail address ImprovMX forwards to |
| GMAIL_APP_PASSWORD | 16-character Google app password |
| ADMIN_PASSWORD | password for /admin |
| MONGODB_URI | MongoDB Atlas connection string |
| DOMAINS | comma-separated, e.g. aureuscart.shop |
| SITE_NAME | name shown on the site |

Render: Build Command `npm install`, Start Command `npm start`.
Gmail: Settings → Forwarding and POP/IMAP → turn IMAP on.
Atlas: Network Access → allow 0.0.0.0/0 so Render can connect.
Messages are deleted after 24 hours.
