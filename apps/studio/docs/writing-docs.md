---
description: How a document here is written, and what each piece of its Markdown turns into on the page.
category: tip
order: 20
---

# Writing a document

> A document is a Markdown file under `apps/studio/docs`. Its address is its file's path: this one is
> `writing-docs.md`, at `/docs/writing-docs`. The build checks every document, and stops with the file and line of
> anything it can't place.

## The top of the file

Every document starts with its frontmatter, then its one `#` title, then a summary as a blockquote.

```md
---
description: One line, for lists and link previews.
category: guide        # guide, fix or tip
layout: steps          # sections (the default), steps or folds
checked: 2026-12-06    # only when every claim was checked that day
---

# Add your first camera

> The whole answer, in a sentence or two.
```

## Headings

- `##` headings are the document's sections. With `layout: steps` they're numbered steps, with `layout: folds` they
  open and close.
- `###` headings go under the `##` before them.
- A heading's id is made from its text. Give one of your own with `{#id}` at its end.
- The first paragraph under a heading introduces it, in a quieter colour.

## Lists

- A plain item starts with `- `.
- ! A watch-out starts with `- ! `: it gets the warning mark.
- -> An aside starts with `- -> `: a pointer somewhere else.
- Numbered items, `1. `, are instructions to follow in order. A watch-out for one goes in a list under it.

## Links

- `[[agent]]` links a word to its entry in the [glossary](glossary), and `[[agent|agents]]` shows other text.
- `[text](fix/camera-not-loading)` links to another document by its path, and `[text](#lists)` to a heading.
- ! Each link is checked: a document or heading that doesn't exist stops the build.

## Blocks

Blocks are written with colons, and their titles go in brackets:

```md
::::choose
:::option[A camera at a site]
When it fits.

- ! What to watch out for.

[Where to go next](#agent-on-site)
:::
::::
```

- `:::checklist` holds a list of things to tick off, restating the document's own steps.
- `:::sources` holds what the document was checked against.
- `:::else` says when this is the wrong document, and `:::next` where to go after it. Both go beside the page.
