# FX-INS-130 discovery blocked by non-skill directory

A `skills/synced/` folder with no SKILL.md makes skill discovery fail. The install
prints the cause (`skills/synced/` has no SKILL.md) and a command that moves the
folder outside the repository. The installer never moves or deletes the folder itself.
