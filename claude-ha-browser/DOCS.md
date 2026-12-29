# Claude Browser

Lets **Claude for Home Assistant** see your dashboards. After changing a
dashboard, theme or card, Claude takes a screenshot, reads the errors on the
page and fixes what is wrong. The pictures appear in the chat.

## Setup

1. Install and start this add-on.
2. Make sure **Claude for Home Assistant** from the same repository is version
   0.1.21 or newer.

There are no options and no web page. Ask Claude something like "show me how the
kitchen dashboard looks on a phone".

## Good to know

- **It can only look.** The browser cannot click, and everything it sends to Home
  Assistant passes a filter that refuses anything but reading.
- **Screenshots are sent to Claude** with your chat, and include whatever the
  page shows, camera images too.
- **Only the Claude add-on can use it.** It opens no ports on your network, and
  other add-ons are refused.
- **Disk and memory.** The add-on takes about 1 GB of disk. Chromium runs only while taking screenshots and for half a minute
  after, and then uses a few hundred MB. On a machine with 1 GB of memory that
  may be too much.
- **It sees what an administrator sees**, but not views limited to certain users,
  or a theme chosen in your own profile.

## Troubleshooting

- **Claude says the add-on is missing** — check that it is started, and that both
  add-ons were installed from the same repository.
- **A card shows an error only in screenshots** — look for `blocked command` in
  the add-on's log and report it; the card reads data in a way the filter does
  not know yet.
