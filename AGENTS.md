# Working on Port4kMUD

How to build, run and test the game (`mud/`) and the web client (`server/`) is
in [.github/copilot-passdown.md](.github/copilot-passdown.md).

## Commit messages

The game shows people its recent changes when they log in, and `launch.sh` makes
those lists from commit messages. So every commit that touches `mud/` or
`server/` must say in its message what it means for the people in the game:

```
Give the woot social its missing messages

Players: The woot emote works now. Try it alone or on another
  player.
Immortals: The new sockets command lists who is connected.
```

- `Players:` goes under the message of the day (MOTD), for everybody. Always
  write it. Use `Players: none` if players will not notice the change; without
  the line they are shown the commit subject, which reads like developer talk.
- `Immortals:` goes under the immortal message of the day (IMOTD), which only
  the staff of the game see. Write it for changes to immortal commands, building
  tools or how the game is run. Leave it out if there is nothing to tell. The
  commit still needs its `Players:` line, often `Players: none`.

For both:

- Use plain words, for somebody who plays the game and does not know the code.
- Write one line for each thing worth telling. Repeat the label for the next one.
- Start the label at the beginning of the line, spelled exactly as above. Indent
  the lines an entry goes on in; a line that is not indented ends it.
- Put the lines in the commits themselves. Merge commits are skipped, and a
  squash merge must keep the lines in its message.

Each list shows the five newest entries. `git log` is public, so an `Immortals:`
line is no place for secrets.
