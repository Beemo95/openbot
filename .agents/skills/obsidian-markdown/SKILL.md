---
name: obsidian-markdown
description: Headless Obsidian Markdown vault skill for reading, searching, and writing Obsidian-flavored Markdown notes (YAML frontmatter, [[wikilinks]], callouts, daily logs) directly on disk without Obsidian GUI or an MCP server.
---

# Obsidian Markdown Skill (Headless)

- **Vault Path**: `/Users/beemo/ObsidianVault`
- **No GUI / No MCP**: Read, search (`grep`/`rg`), and write `.md` files directly using standard filesystem tools.
- **Conventions**:
  - Include YAML frontmatter (`title`, `date`, `tags`) at the top of new notes.
  - Use `[[wikilinks]]` for cross-note references and GitHub-style callouts (`> [!NOTE]`, `> [!IMPORTANT]`).
  - Store quick captures in `00-Inbox/`, project notes in `10-Projects/`, and daily logs in `20-Daily/YYYY-MM-DD.md`.
