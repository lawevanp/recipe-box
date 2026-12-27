# Recipe Box

A simple static recipe website, ready for GitHub Pages. No build step and no server code.

## Pages
- `index.html`: home page with search, browse-by-type tiles, and recently added recipes
- `recipes.html`: searchable list with type filters (`?q=chicken`, `?type=dessert`)
- `recipe.html?id=...`: single recipe view with checkable ingredients

## Phone app, screen on, and signing in
- **Install it like an app:** open the site on your phone. On Android (Chrome), tap **📲 Install app**
  at the bottom of any page, or use the menu → **Install app**. On iPhone (Safari), tap the Share
  button → **Add to Home Screen**. The app opens full screen and recipes you've opened still work offline.
- **Keep screen on:** every recipe has a **Keep Screen On: Off / On** switch; set it to **On** so the phone doesn't dim
  while you cook. It stays on as you move between recipes until you turn it off.
- **Review page:** the **🔑 Review submissions** link at the bottom of every page goes straight to
  `/admin`. On Android, long-press the app icon for a **Review submissions** shortcut. Sign-in lasts a
  year, and your phone's password manager offers to save the password.

## Adding / editing recipes
Every recipe lives in one plain-text file: [`data/recipes.txt`](data/recipes.txt). The top of that
file explains the layout. In short: a title line, a `Category:` line, then sections like
`Ingredients:` and `Directions:`, with recipes separated by a line of dashes.

You can edit it right on GitHub (open the file, click the pencil icon, then **Commit changes**) and
the site updates within a minute or two.

### Adding a recipe from a photo
Click **+ Add recipe** on the site. Anyone can send photos from https://recipe-box-submit.lawevanp.workers.dev/, and
you review them at https://recipe-box-submit.lawevanp.workers.dev/admin and click **Approve**.
Then ask Claude Code to "add the approved submissions to Recipe Box": it types them up, adds
them to `data/recipes.txt`, and pushes. Setup details are in [worker/SETUP.md](worker/SETUP.md).

### Editing a recipe on the site
Every recipe page has a **✏️ Suggest an edit** button at the bottom. Anyone can change the name, dish
type or text; nothing changes on the site until you approve it on `/admin`, which shows what was taken
out (red) and added (green). You can adjust an edit before approving it. Edits are never auto-approved.
Approved edits go on the site along with approved recipes.

### Recipe photos
Each recipe can have a cover photo (shown at the top and on its card) and extra photos, each
credited to whoever made or took it. People add them when sending a new recipe, or from the
**Add a cover photo / Add your photo** button on any recipe page. They go through the same
approval on `/admin`. Approved photos are copied into the [`photos/`](photos/) folder and listed in
the recipe with lines like `Cover photo: photos/apple-pie-1.jpg | by Jane`; the copies in
Cloudflare are then deleted automatically.

Categories: `breakfast`, `entree`, `side`, `soup`, `bread`, `dessert`, `snack`, `sauce`.
To add or rename categories, edit the `CATEGORIES` list at the top of [`js/app.js`](js/app.js).

Note: the pages load the recipe file over the web, so opening `index.html` straight from your
computer shows a "couldn't load" message. Use the GitHub Pages link instead.

## Publishing on GitHub Pages
1. Create a new repository on GitHub and push this folder to it.
2. In the repo, go to **Settings → Pages**, set **Source** to "Deploy from a branch",
   pick `main` and `/ (root)`, then save.
3. The site will appear at `https://<your-username>.github.io/<repo-name>/` within a minute or two.
