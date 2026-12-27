#!/usr/bin/env python3
"""Apply approved recipe edits to data/recipes.txt.

Usage: python3 tools/apply_edits.py approved.json   (the saved output of /api/approved)

Only handles submissions with kind "edit"; see docs/add-submissions.md. An edit is applied only if
the recipe still reads exactly as it did when the edit was made. Otherwise it is held back.
The splitting rules match splitRecipe() in worker/worker.js; keep them in step.
"""
import json
import re
import sys
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
CATEGORIES = {"breakfast", "entree", "side", "soup", "bread", "dessert", "snack", "sauce"}
PHOTO_LINE = re.compile(r"\s*(?:cover photo|photo):", re.I)
CATEGORY_LINE = re.compile(r"\s*category:", re.I)
SEPARATOR = re.compile(r"\s*(?:-{10,}|={10,})\s*")
DASHES = "\n\n" + "-" * 60 + "\n\n"


def tidy(s):
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(l.rstrip(" \t") for l in s.split("\n")).strip("\n")


def split_recipe(block):
    lines = block.strip().split("\n")
    cat = next((l for l in lines[1:] if CATEGORY_LINE.match(l)), "")
    photos = [l.strip() for l in lines[1:] if PHOTO_LINE.match(l)]
    body = [l for l in lines[1:] if not CATEGORY_LINE.match(l) and not PHOTO_LINE.match(l)]
    return {"title": lines[0].strip(), "category": CATEGORY_LINE.sub("", cat, count=1).strip().lower(),
            "body": tidy("\n".join(body))}, photos


def build(r, photos):
    # A section heading right after the top lines gets a blank line before it.
    gap = [""] if r["body"].split("\n")[0].endswith(":") else []
    return "\n".join([r["title"], f"Category: {r['category']}", *photos, *gap, r["body"]])


def problem(r):
    lines = r["body"].split("\n")
    if not r["title"] or "\n" in r["title"] or SEPARATOR.fullmatch(r["title"]):
        return "the new recipe name isn't usable"
    if r["category"] not in CATEGORIES:
        return "the dish type isn't one the site uses"
    if not r["body"] or any(SEPARATOR.fullmatch(l) or CATEGORY_LINE.match(l) or PHOTO_LINE.match(l) for l in lines):
        return "the new text would break the recipe file"
    return ""


def add_line(path, line):
    old = path.read_text(encoding="utf-8") if path.exists() else ""
    path.write_text(old + ("\n" if old and not old.endswith("\n") else "") + line + "\n", encoding="utf-8")


def main():
    subs = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    imported, held = DATA / "imported-submissions.txt", DATA / "held-submissions.txt"
    done = set(imported.read_text(encoding="utf-8").split())
    done |= {l.split()[0] for l in held.read_text(encoding="utf-8").splitlines() if l.strip()}
    edits = sorted((s for s in subs if s["kind"] == "edit" and s["id"] not in done), key=lambda s: s["createdAt"])
    if not edits:
        print("No new edits.")
        return

    path = DATA / "recipes.txt"
    full = path.read_text(encoding="utf-8")
    start = list(re.finditer(r"^={10,}[ \t]*\n", full, re.M))[-1].end()
    blocks = [b.strip() for b in re.split(r"^-{10,}[ \t]*$", full[start:], flags=re.M) if b.strip()]

    for s in edits:
        if not re.fullmatch(r"[0-9a-f-]{36}", s["id"]):
            print("Skipped an edit with a bad id.")
            continue
        titles = [split_recipe(b)[0]["title"] for b in blocks]
        after = {k: str(s["after"][k]) for k in ("title", "category", "body")}
        reason = problem(after)
        if s["target"] not in titles:
            reason = "Edit: no recipe on the site has that name any more."
        elif reason:
            reason = f"Edit: {reason}."
        else:
            i = titles.index(s["target"])
            now, photos = split_recipe(blocks[i])
            if now != s["before"]:
                reason = "Edit: the recipe changed on the site after this edit was made."
            elif after["title"] != now["title"] and after["title"] in titles:
                reason = "Edit: another recipe already has the new name."
        if reason:
            add_line(held, f"{s['id']}\t{reason}")
            print(f"HELD    {s['target']!r}: {reason}")
            continue
        blocks[i] = build(after, photos)
        path.write_text(full[:start] + DASHES.join(blocks) + "\n", encoding="utf-8")
        add_line(imported, s["id"])
        renamed = f" (now {after['title']!r})" if after["title"] != s["target"] else ""
        print(f"EDITED  {s['target']!r}{renamed}")


if __name__ == "__main__":
    main()
