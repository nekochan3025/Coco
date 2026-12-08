# Coco
Inventory app for Annie Abella Deala Coco Lumber and Native Products

## Android app (v11, inventory only)
Works offline; an Admin presses **Approve & upload** to copy the records to the cloud.
- Code: `app/www/` (business rules in `core.js`). Tests: `npm test` inside `app/`.
- Database: run the whole of `supabase/schema.sql` in Supabase > SQL Editor.
- APK: GitHub > Actions > "Android app" (needs the `SIGNING_KEY_BASE64` and `SIGNING_PASSWORD` secrets). The file appears on the Releases page.
- In-app update: raise the version in `app/www/app.js` and `app/package.json`, run `python app/scripts/make_update.py`, push `update/`.
- `index.html` here is still the v9 website.
